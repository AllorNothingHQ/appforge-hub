// The process runner on its own (server/src/runtime/runner.ts): starts and stops that overlap, and no start
// without the sandbox. Each test app writes its process id to pids.txt, so every process that ran is counted.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import { serverDir, startHub } from "./helpers.mjs";

const PORT = 24000 + Math.floor(Math.random() * 400);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "appforge-runner-"));
let runner;

test.before(async () => {
  process.env.APPFORGE_DATA_DIR = path.join(root, "data");
  process.env.APPFORGE_RUNTIME_TEMPLATE = path.join(serverDir, "runtime-template");
  runner = await tsImport("../src/runtime/runner.ts", import.meta.url);
});
test.after(() => runner?.stopAll());

function makeApp(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, "server.js"),
    `require("fs").appendFileSync(__dirname + "/pids.txt", process.pid + "\\n");
require("http").createServer((q, s) => s.end("ok")).listen(process.env.PORT);`
  );
  return dir;
}

function pids(dir) {
  try {
    return fs.readFileSync(path.join(dir, "pids.txt"), "utf8").trim().split("\n").map(Number);
  } catch {
    return [];
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("two starts at once run one process, and stop ends it", async () => {
  const dir = makeApp("twice");
  const [a, b] = await Promise.all([runner.startApp("twice", dir), runner.startApp("twice", dir)]);
  await runner.stopApp("twice");
  const started = pids(dir);
  const left = started.filter(alive);
  left.forEach((pid) => process.kill(pid));
  assert.equal(a.crashed, false, a.error);
  assert.deepEqual(b, a);
  assert.equal(started.length, 1, "processes started: " + started);
  assert.deepEqual(left, [], "a process was never stopped");
});

test("a stop during a start leaves nothing running", async () => {
  const dir = makeApp("stopped");
  const start = runner.startApp("stopped", dir);
  await runner.stopApp("stopped");
  await start;
  const running = runner.isRunning("stopped");
  await runner.stopApp("stopped");
  assert.equal(running, false, "the app still runs after stop");
});

test("stop, then start again while the first start still watches for a crash: the app runs", async () => {
  const dir = makeApp("restart");
  const first = runner.startApp("restart", dir);
  while (!runner.isRunning("restart")) await new Promise((r) => setTimeout(r, 5));
  await runner.stopApp("restart");
  const second = await runner.startApp("restart", dir);
  assert.equal(second.crashed, false, second.error);
  assert.equal(runner.isRunning("restart"), true);
  await first;
  await runner.stopApp("restart");
});

test("without Node's permission model no app is started and no AI is asked", async () => {
  // A hub on a Node without --permission: the same Node, with the flag taken out of the list it reports.
  const preload = path.join(root, "no-permission.mjs");
  fs.writeFileSync(
    preload,
    `const flags = new Set([...process.allowedNodeEnvironmentFlags].filter((f) => f !== "--permission"));
Object.defineProperty(process, "allowedNodeEnvironmentFlags", { value: flags });`
  );
  const hub = await startHub({
    port: PORT,
    env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, AI_PROVIDER: "openai_compatible", AI_BASE_URL: "http://127.0.0.1:9/v1" },
  });
  try {
    await hub.claim();
    const { id } = (await hub.api("POST", "/api/projects", { body: { name: "No sandbox" } })).json;
    const run = await hub.api("POST", `/api/projects/${id}/run`);
    assert.equal(run.status, 503, run.text);
    assert.match(run.json.error, /sandbox/);
    assert.equal((await hub.api("GET", `/api/projects/${id}`)).json.running, false);
    const chat = await hub.api("POST", `/api/projects/${id}/chat`, { body: { message: "make an app" } });
    assert.equal(chat.status, 503, chat.text);
    assert.match(chat.json.error, /sandbox/);
    assert.deepEqual((await hub.api("GET", `/api/projects/${id}`)).json.messages, []);
  } finally {
    await hub.stop();
  }
});
