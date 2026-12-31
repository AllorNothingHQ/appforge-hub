// The chat route against a fake AI provider on 127.0.0.1: what is sent to the model, and what happens to the
// project when the answer is cut off. No test calls a real provider.
// Needs the runtime template's packages: cd server/runtime-template && npm ci
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startHub } from "./helpers.mjs";

const PORT = 23500 + Math.floor(Math.random() * 400);
const RESULT_MARKER = "\n===APPFORGE_RESULT===\n";
let hub;
let ai;
/** The request bodies the fake provider received, and the answers it still has to give. */
let requests = [];
let answers = [];

const file = (name, content) => `===FILE: ${name}===\n${content}\n===END FILE===\n`;
const answer = (...files) => `===SUMMARY===\nDone.\n===END SUMMARY===\n${files.join("")}`;
const okServer = (note) => `// ${note}\nrequire("http").createServer((q, s) => s.end("ok")).listen(process.env.PORT);`;

function openAiStream(res, { text, stop = "stop" }) {
  const chunk = (delta, finish_reason = null) =>
    res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  chunk({ role: "assistant", content: text });
  if (stop) chunk({}, stop);
  res.end("data: [DONE]\n\n");
}

function anthropicStream(res, { text, stop = "end_turn" }) {
  const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  send({ type: "message_start", message });
  // Current models think first; the block must not disturb the text.
  send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
  send({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "abc" } });
  send({ type: "content_block_stop", index: 0 });
  send({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
  send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } });
  send({ type: "content_block_stop", index: 1 });
  send({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  send({ type: "message_stop" });
  res.end();
}

test.before(async () => {
  ai = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      const next = answers.shift();
      if (!next) return res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"no answer scripted"}}');
      res.writeHead(200, { "content-type": "text/event-stream" });
      (req.url.endsWith("/messages") ? anthropicStream : openAiStream)(res, next);
    });
  });
  await new Promise((r) => ai.listen(0, "127.0.0.1", r));
  // The Anthropic SDK takes its address from ANTHROPIC_BASE_URL, so it can only reach the fake one.
  hub = await startHub({ port: PORT, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${ai.address().port}` } });
  await hub.claim();
});
test.after(async () => {
  await hub?.stop();
  ai?.closeAllConnections();
  ai?.close();
});

async function useProvider(kind) {
  const r = await hub.api("PUT", "/api/settings", {
    body: { ai_provider: kind, ai_base_url: kind === "anthropic" ? "" : `http://127.0.0.1:${ai.address().port}/v1`, ai_api_key: "test", ai_model: "m" },
  });
  assert.equal(r.status, 200);
}

async function newProject() {
  const { id } = (await hub.api("POST", "/api/projects", { body: { name: "AI app" } })).json;
  return { id, dir: path.join(hub.dataDir, "projects", id) };
}

/** Sends one chat message with scripted answers; gives the result and the requests the provider saw. */
async function chat(id, message, ...scripted) {
  requests = [];
  answers = scripted;
  const r = await hub.api("POST", `/api/projects/${id}/chat`, { body: { message } });
  const at = r.text.indexOf(RESULT_MARKER);
  return { status: r.status, requests, result: at === -1 ? r.json : JSON.parse(r.text.slice(at + RESULT_MARKER.length)) };
}

const lastMessage = (request) => request.messages.at(-1);

test("a follow-up request sends the project's current files, hand edits included, and nothing private", async () => {
  await useProvider("openai_compatible");
  const { id, dir } = await newProject();
  const first = await chat(id, "make an app", { text: answer(file("server.js", okServer("first version"))) });
  assert.equal(first.result.crashed, false, JSON.stringify(first.result));

  const edited = okServer("edited by hand: keep me");
  assert.equal((await hub.api("PUT", `/api/projects/${id}/file`, { body: { path: "server.js", content: edited } })).status, 200);
  fs.writeFileSync(path.join(dir, "data.sqlite"), "PRIVATE-DATABASE");
  fs.writeFileSync(path.join(dir, ".env"), "PRIVATE-ENV");
  fs.writeFileSync(path.join(dir, "public", "logo.png"), Buffer.from([0x89, 0x50, 0, 1, 2]));

  const second = await chat(id, "add a title", { text: answer(file("public/title.txt", "Title")) });
  assert.equal(second.result.error, undefined);
  const sent = lastMessage(second.requests[0]);
  assert.equal(sent.role, "user");
  assert.ok(sent.content.includes(file("server.js", edited)), "current server.js was not sent:\n" + sent.content.slice(0, 500));
  assert.ok(sent.content.includes("===FILE: public/index.html==="));
  assert.ok(sent.content.trimEnd().endsWith("add a title"), "the request itself comes last");
  assert.match(sent.content, /public\/logo\.png/, "a binary file is named");
  const everything = JSON.stringify(second.requests[0]);
  assert.doesNotMatch(everything, /PRIVATE-|===FILE: lib\/(aon-signin\/|auth\.js)/);
  // Only the newest message carries files, and they are not stored in the chat.
  assert.equal(everything.split("===FILE: public/index.html===").length - 1, 2, "once in the format rules, once as a file");
  const { messages } = (await hub.api("GET", `/api/projects/${id}`)).json;
  assert.deepEqual(messages.filter((m) => m.role === "user").map((m) => m.content), ["make an app", "add a title"]);
});

test("the crash-fix retry sends the files that crashed", async () => {
  await useProvider("openai_compatible");
  const { id } = await newProject();
  const bad = 'throw new Error("boom at start");';
  const r = await chat(id, "make an app", { text: answer(file("server.js", bad)) }, { text: answer(file("server.js", okServer("fixed"))) });
  assert.equal(r.result.crashed, false, JSON.stringify(r.result));
  assert.equal(r.requests.length, 2);
  const retry = lastMessage(r.requests[1]).content;
  assert.ok(retry.includes(file("server.js", bad)), retry.slice(0, 500));
  assert.match(retry, /crashed immediately on startup/);
});

test("a file the model was not shown is not overwritten", async () => {
  await useProvider("openai_compatible");
  const { id, dir } = await newProject();
  fs.writeFileSync(path.join(dir, ".env"), "KEY=1");
  const before = fs.readFileSync(path.join(dir, "server.js"));
  const r = await chat(id, "change it", { text: answer(file("server.js", okServer("new")), file("./.env", "KEY=2")) });
  assert.match(r.result.error ?? "", /\.env/);
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "KEY=1");
  assert.ok(fs.readFileSync(path.join(dir, "server.js")).equals(before), "nothing of the answer was saved");
});

const cut = answer(file("public/a.txt", "whole")) + "===FILE: server.js===\nconst half = ";
const cases = [
  // Every block is whole in the stop-reason cases, so only the stop reason tells that files are missing.
  ["openai_compatible", "finish_reason length", { text: answer(file("server.js", okServer("part"))), stop: "length" }],
  ["openai_compatible", "finish_reason content_filter", { text: answer(file("server.js", okServer("part"))), stop: "content_filter" }],
  ["openai_compatible", "a file block without its end, normal stop", { text: cut }],
  ["openai_compatible", "a file block without its end, no finish_reason", { text: cut, stop: null }],
  ["openai_compatible", "a new file block inside an open one", { text: cut + "\n" + file("public/b.txt", "b") }],
  ["anthropic", "stop_reason max_tokens", { text: answer(file("server.js", okServer("part"))), stop: "max_tokens" }],
  ["anthropic", "stop_reason refusal", { text: answer(file("server.js", okServer("part"))), stop: "refusal" }],
];
for (const [provider, name, scripted] of cases) {
  test(`a cut-off answer changes no file (${provider}: ${name})`, async () => {
    await useProvider(provider);
    const { id, dir } = await newProject();
    const before = fs.readFileSync(path.join(dir, "server.js"));
    const r = await chat(id, "change it", scripted);
    assert.equal(r.requests.length, 1, "the fake provider was called once");
    assert.ok(r.result.error, "the chat reports no problem: " + JSON.stringify(r.result));
    assert.ok(fs.readFileSync(path.join(dir, "server.js")).equals(before), "server.js was overwritten");
    assert.equal(fs.existsSync(path.join(dir, "public", "a.txt")), false);
  });
}

test("a cut-off crash fix says that the crashing attempt before it was saved", async () => {
  await useProvider("openai_compatible");
  const { id, dir } = await newProject();
  const bad = 'throw new Error("boom at start");';
  const r = await chat(id, "make an app", { text: answer(file("server.js", bad)) }, { text: answer(file("server.js", okServer("part"))), stop: "length" });
  assert.equal(r.requests.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, "server.js"), "utf8"), bad);
  assert.doesNotMatch(r.result.error, /no file was changed|nothing was changed/i);
  assert.match(r.result.error, /previous attempt were saved/);
});

test("a whole Anthropic answer is saved, and the output limit leaves room for a full app", async () => {
  await useProvider("anthropic");
  const { id, dir } = await newProject();
  const r = await chat(id, "make an app", { text: answer(file("server.js", okServer("whole"))) });
  assert.equal(r.result.error, undefined);
  assert.equal(r.result.crashed, false);
  assert.equal(fs.readFileSync(path.join(dir, "server.js"), "utf8"), okServer("whole"));
  assert.ok(r.requests[0].max_tokens >= 64000, `max_tokens ${r.requests[0].max_tokens}`);
});
