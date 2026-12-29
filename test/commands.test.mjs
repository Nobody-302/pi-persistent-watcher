// node --test test/commands.test.mjs     Exit codes and cancelling, with real processes and a temporary state dir.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const agentDir = mkdtempSync(join(tmpdir(), "watcher-cmd-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { default: extension } = await import("../src/index.ts");
const on = {}, tools = {}, pings = [];
extension({ on: (e, f) => (on[e] = f), registerTool: (t) => (tools[t.name] = t), registerMessageRenderer() {}, sendMessage: (m) => pings.push(m) });
const ctx = { hasUI: true, cwd: agentDir, ui: { setStatus() {} } };
await on.session_start({ reason: "startup" }, ctx);
const call = async (name, input) => { const r = await tools[name].execute("1", input, undefined, undefined, ctx); return { text: r.content[0].text, id: r.details.id }; };
const until = async (cond, ms = 15_000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return Boolean(cond()); };
const run = async (command) => { const { id } = await call("watch_start", { command }); await until(() => pings.some((p) => p.details.id === id)); return pings.find((p) => p.details.id === id)?.details; };
const sleeper = () => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const kids = [];
after(async () => { for (const k of kids) k.kill(); await on.session_shutdown({ reason: "quit" }, ctx); rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test("a command that calls exit keeps its exit code", async () => {
  const [good, bad, strict, plain] = await Promise.all([run("echo hi; exit 0"), run("exit 3"), run("set -e; false; echo no"), run("echo hi # a comment")]);
  assert.deepEqual([good.status, good.exitCode], ["done", 0]);
  assert.deepEqual([bad.status, bad.exitCode], ["failed", 3]);
  assert.deepEqual([strict.status, strict.exitCode], ["failed", 1]);
  assert.deepEqual([plain.status, plain.exitCode], ["done", 0]);
});
test("cancelling a pid watcher leaves the process alone, unless kill is true", async () => {
  const child = sleeper();
  kids.push(child);
  let gone = false;
  child.on("exit", () => (gone = true));
  const first = await call("watch_start", { pid: child.pid });
  assert.match((await call("watch_cancel", { id: first.id })).text, /was left running/);
  assert.equal(await until(() => gone, 1500), false);
  const second = await call("watch_start", { pid: child.pid });
  await call("watch_cancel", { id: second.id, kill: true });
  assert.equal(await until(() => gone), true);
});
