// node --test test/pings.test.mjs     Who gets a watcher's ping. Fake Pi, real commands, temporary state dir.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const agentDir = mkdtempSync(join(tmpdir(), "watcher-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const STATE = join(agentDir, "watchers");
let copies = 0;
const load = () => import(`../src/index.ts?copy=${++copies}`); // Pi gives every session its own copy

/** A session with its own copy of the extension, as Pi does it. */
async function session(hasUI, { bind = true } = {}) {
  const h = {}, tools = {}, pings = [], s = { pings, broken: false };
  (await load()).default({ on: (e, f) => (h[e] = f), registerTool: (t) => (tools[t.name] = t), registerMessageRenderer() {}, sendMessage: (m) => { if (s.broken) throw new Error("stale"); pings.push(m); } });
  const ctx = { hasUI, cwd: agentDir, ui: { setStatus() {} } };
  s.start = () => h.session_start({ reason: "startup" }, ctx);
  s.end = (reason = "quit") => h.session_shutdown({ reason }, ctx);
  s.tool = async (name, input) => { const r = await tools[name].execute("1", input, undefined, undefined, ctx); return { text: r.content[0].text, id: r.details?.id }; };
  if (bind) await s.start();
  return s;
}
const wait = async (cond, ms = 9000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return cond(); };
const rest = (ms) => new Promise((r) => setTimeout(r, ms));
const record = (id, more) => { mkdirSync(STATE, { recursive: true }); writeFileSync(join(STATE, `${id}.json`), JSON.stringify({ id, mode: "command", command: "x", startedAt: Date.now(), status: "done", exitCode: 0, finishedAt: Date.now(), ...more })); };
const KEY = Symbol.for("persistent-watcher:shared");
beforeEach(() => { rmSync(STATE, { recursive: true, force: true }); delete globalThis[KEY]; });
after(() => rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

test("the main chat gets its own ping, once, with the command", async () => {
  const main = await session(true);
  const r = await main.tool("watch_start", { command: "echo hello; exit 3" });
  assert.match(r.text, /You will be pinged/);
  assert.ok(await wait(() => main.pings.length));
  await rest(300);
  assert.equal(main.pings.length, 1);
  assert.match(main.pings[0].content, /Exit code: 3[\s\S]*hello/);
  assert.equal(main.pings[0].details.command, "echo hello; exit 3");
  await main.end();
});
test("a helper does not take the main chat's pings", async () => {
  const main = await session(true);
  record("w-missed");
  const helper = await session(false);
  assert.equal(helper.pings.length, 0);
  await main.tool("watch_start", { seconds: 0.3 });
  assert.ok(await wait(() => main.pings.length));
  assert.equal(helper.pings.length, 0);
  await helper.end(); await main.end();
});
test("a helper's watcher pings the main chat, also when the helper is gone", async () => {
  const main = await session(true), helper = await session(false);
  const r = await helper.tool("watch_start", { command: "sleep 1; echo from helper" });
  assert.match(r.text, /The main chat, not you/);
  await helper.end();
  assert.ok(await wait(() => main.pings.length));
  assert.match(main.pings[0].content, /from helper/);
  assert.equal(helper.pings.length, 0);
  await main.end();
});
test("a watcher that finishes after /reload still pings", async () => {
  const old = await session(true);
  await old.tool("watch_start", { command: "sleep 1; echo after reload" });
  await old.end("reload");
  const main = await session(true);
  assert.ok(await wait(() => main.pings.length));
  await rest(5500); // the new copy also polls every 5 seconds
  assert.equal(main.pings.length, 1);
  assert.equal(old.pings.length, 0);
  assert.doesNotMatch(main.pings[0].content, /not running/);
  await main.end();
});
test("what finished while Pi was closed is delivered at the next start, once", async () => {
  record("w-late");
  const main = await session(true);
  assert.equal(main.pings.length, 1);
  await main.end();
  const next = await session(true);
  assert.equal(next.pings.length, 0);
  await next.end();
});
test("a failed send is tried again", async () => {
  record("w-late");
  const bad = await session(true, { bind: false });
  bad.broken = true;
  await bad.start(); await bad.end();
  const main = await session(true);
  assert.equal(main.pings.length, 1);
  await main.end();
});
test("another open Pi window keeps its watchers; a closed one does not", async () => {
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  record("w-other", { ownerPid: other.pid });
  const sign = join(STATE, `pi-${other.pid}.alive`);
  writeFileSync(sign, "");
  const a = await session(true);
  assert.equal(a.pings.length, 0);
  await a.end();
  utimesSync(sign, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000)); // same id, but no Pi any more
  const b = await session(true);
  assert.equal(b.pings.length, 1);
  await b.end();
  other.kill();
});
test("pi -p gets its own pings and leaves the others alone", async () => {
  record("w-missed");
  const p = await session(false);
  assert.equal(p.pings.length, 0);
  const r = await p.tool("watch_start", { seconds: 0.2 });
  assert.match(r.text, /You will be pinged/);
  assert.ok(await wait(() => p.pings.length));
  assert.equal(p.pings[0].details.id, r.id);
  await p.end();
});
test("a helper can cancel, and a cancelled watcher does not ping", async () => {
  const main = await session(true), helper = await session(false);
  const r = await helper.tool("watch_start", { seconds: 0.5 });
  assert.match((await helper.tool("watch_cancel", { id: r.id })).text, /Cancelled/);
  await rest(800);
  assert.equal(main.pings.length + helper.pings.length, 0);
  await main.end();
});
