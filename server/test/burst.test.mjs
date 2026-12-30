// AoN Sign-In 2.2.0: a try is counted before the slow check (S-RATE-5), so requests that arrive together get 10
// guesses, not one each. A try that says nothing about the password or code is given back. Checked in the hub and
// in a generated app (runtime-template/lib/auth.js). The single sign-on callback is checked in signin2.test.mjs.
// Needs the runtime template's packages: cd server/runtime-template && npm ci
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startHub } from "./helpers.mjs";
import { totpCode } from "../lib/aon-signin/index.js";

const PORT = 23000 + Math.floor(Math.random() * 200);
const random = () => randomBytes(12).toString("base64url"); // long enough for the password rule (S-PASS-4)
const mine = random();
const WRONG_CODE = "AAAA-AAAA-AAAA-AAAA";
const BURST = 30;
const burst = (send) => Promise.all(Array.from({ length: BURST }, (_, i) => send(i)));

// At most `max` answers "wrong", at least one, and every other answer "too many tries".
function assertLimited(results, max = 10) {
  const n = (status) => results.filter((r) => r.status === status).length;
  assert.ok(n(401) > 0 && n(401) <= max, `${n(401)} of ${results.length} tries were checked, at most ${max} may be`);
  assert.equal(n(429), results.length - n(401), results.map((r) => r.status).join(","));
}

test("the hub: tries that arrive together (S-RATE-5)", async (t) => {
  const hub = await startHub({ port: PORT, env: { TRUSTED_PROXIES: "127.0.0.1" } });
  t.after(() => hub.stop());
  // Each check has its own client address behind the trusted proxy, so the address cap (S-RATE-4) never decides.
  const from = (client) => (url, body, opts = {}) => hub.api("POST", `/api/auth/${url}`, { body, headers: { "x-forwarded-for": client }, ...opts });

  await t.test("first login: at most 10 of 30 wrong codes are checked; refused new passwords are not counted", async () => {
    await hub.hubCode();
    const wrong = from("192.168.50.1");
    assertLimited(await burst(() => wrong("setup", { username: "aon0829", code: WRONG_CODE, password: "x", repeat: "x" })));
    const code = await hub.hubCode();
    const short = from("192.168.50.2");
    for (let i = 0; i < 12; i++) {
      const r = await short("setup", { username: "aon0829", code, password: "short", repeat: "short" });
      assert.equal(r.status, 400, `try ${i + 1}: ${r.text}`);
    }
    await hub.claim(mine);
  });

  await t.test("sign-in: at most 10 of 30 wrong passwords are checked", async () => {
    const req = from("203.0.113.1");
    assertLimited(await burst(() => req("login", { username: "aon0829", password: random() })));
    assert.equal((await req("login", { username: "aon0829", password: mine })).status, 429);
  });

  await t.test("a fault gives the try back: 12 internal errors do not block the sign-in", async () => {
    const req = from("203.0.113.4");
    const db = new DatabaseSync(path.join(hub.dataDir, "appforge.db"));
    try {
      db.exec("ALTER TABLE users RENAME COLUMN role TO role_gone"); // the sign-in reads it after the try is counted
      for (let i = 0; i < 12; i++) assert.equal((await req("login", { username: "aon0829", password: mine })).status, 500, `try ${i + 1}`);
      db.exec("ALTER TABLE users RENAME COLUMN role_gone TO role");
    } finally {
      db.close();
    }
    assert.equal((await req("login", { username: "aon0829", password: mine })).status, 200);
  });

  await t.test("second step: at most 10 of 30 wrong tries to turn it off, or of 30 wrong codes, are checked", async () => {
    const req = from("203.0.113.2");
    const begin = await req("2fa/begin");
    const on = await req("2fa/enable", { code: totpCode(begin.json.secret, Math.floor(Date.now() / 1000)) });
    assert.equal(on.status, 200, on.text);
    assertLimited(await burst(() => req("2fa/disable", { password: random(), code: "000000" })));

    // Four right passwords count as four tries, so six codes are left.
    const again = from("203.0.113.3");
    const steps = [];
    for (let i = 0; i < 4; i++) {
      const r = await again("login", { username: "aon0829", password: mine }, { auth: false });
      assert.deepEqual(r.json, { secondStep: true });
      steps.push(/appforge_2fa=[^;]+/.exec(r.headers.getSetCookie().join("\n"))[0]);
    }
    const code = (i) =>
      fetch(`${hub.base}/api/auth/login/code`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.3", cookie: steps[i % 4] },
        body: JSON.stringify({ code: "not-a-code" }),
      });
    assertLimited(await burst(code), 6);
  });
});

test("a generated app: tries that arrive together (S-RATE-5)", async (t) => {
  const hub = await startHub({ port: PORT + 200 });
  t.after(() => hub.stop());
  await hub.claim(mine);
  const id = (await hub.api("POST", "/api/projects", { body: { name: "Burst app" } })).json.id;
  const run = await hub.api("POST", `/api/projects/${id}/run`);
  assert.equal(run.status, 200, run.text);
  const base = await hub.previewUrl(id);
  for (let i = 0; i < 100 && (await fetch(`${base}api/health`)).status === 502; i++) await new Promise((r) => setTimeout(r, 100));
  const call = async (url, body) => {
    const r = await fetch(`${base}api/auth/${url}`, {
      method: "POST",
      headers: { origin: "null", "sec-fetch-site": "cross-site", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };

  const code = await hub.appCode(id);
  for (let i = 0; i < 12; i++) {
    const r = await call("setup", { username: "aon0829", code, password: "short", repeat: "short" });
    assert.equal(r.status, 400, `a refused new password is not a wrong try (try ${i + 1}): ${r.text}`);
  }
  const claimed = await call("setup", { username: "aon0829", code, password: mine, repeat: mine });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal((await call("users", { username: "kid", password: mine })).status, 201);

  await t.test("sign-in: at most 10 of 30 wrong passwords are checked", async () => {
    assertLimited(await burst(() => call("login", { username: "kid", password: random() })));
  });

  await t.test("password change: 12 right ones in a row all work; at most 10 of 30 wrong ones are checked", async () => {
    for (let i = 0; i < 12; i++) {
      const r = await call("password", { current: mine, password: mine, repeat: mine });
      assert.equal(r.status, 200, `change ${i + 1}: ${r.text}`);
    }
    assertLimited(await burst(() => call("password", { current: random(), password: mine, repeat: mine })));
  });
});
