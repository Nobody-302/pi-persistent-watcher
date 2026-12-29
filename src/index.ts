/**
 * persistent-watcher
 * ==================
 *
 * Background "watchers" that SURVIVE pi exiting/restarting and PING the agent
 * automatically when they finish, via pi.sendMessage(..., { triggerTurn: true }).
 *
 * Unlike pi-background's bg_run (whose jobs die when pi closes), watcher state
 * lives on disk in <agentDir>/watchers, so:
 *   - a command watcher keeps running after pi exits (detached child on posix;
 *     the shell opens its own log/rc files, so output survives parent death —
 *     inherited file-handle stdio is unreliable with Git Bash on Windows);
 *   - when pi restarts, session_start scans the state dir, re-attaches to
 *     anything still running, and delivers completion pings that were missed
 *     while pi was down.
 *
 * Modes: command (shell command + exit code capture), pid (wait for a process
 * to exit), delay (wait N seconds), file (wait for a file create/change).
 *
 * Tools: watch_start, watch_list, watch_cancel.
 *
 * Who gets the ping: the main chat, always. Pi loads this file again for every
 * session, helpers (sub-agents) included, so what the copies share lives on
 * globalThis. A helper hands its watcher to the main chat's copy, which is still
 * there when the helper is not. With several Pi windows open, each window keeps
 * the watchers started in it; the next session start picks up those of a window
 * that is gone.
 */

import * as fs from "node:fs";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	getAgentDir,
	getShellConfig,
	SHELL_COMMAND_ENV_VAR,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------- types

type WatchMode = "command" | "pid" | "delay" | "file";
type WatchStatus = "running" | "done" | "failed" | "lost" | "cancelled";

interface WatchRecord {
	id: string;
	mode: WatchMode;
	label?: string;
	command?: string;
	pid?: number;
	delayMs?: number;
	path?: string;
	startedAt: number;
	childPid?: number;
	logPath?: string;
	rcPath?: string;
	dueAt?: number;
	status: WatchStatus;
	exitCode?: number;
	finishedAt?: number;
	note?: string;
	ownerPid?: number; // the Pi process that delivers the ping
}

// ------------------------------------------- state shared by every copy in this process

/** What a session's copy does for a watcher, so another copy can hand one over. */
interface Host {
	spawnCommand(rec: WatchRecord, cwd: string): void;
	armPidPoll(rec: WatchRecord): void;
	armDelay(rec: WatchRecord): void;
	armFileWatch(rec: WatchRecord): void;
	stopResource(id: string): void;
	updateFooter(): void;
	deliverPing(rec: WatchRecord, note?: string): Promise<boolean>;
}
interface Shared {
	main?: Host; // the chat the user sees; missing for a moment during /reload and /new
	hadMain: boolean; // this process has a main chat, so a session without a window is a helper
	pinged: Set<string>; // completion pings already delivered by this process
}
const shared: Shared = ((globalThis as any)[Symbol.for("persistent-watcher:shared")] ??= { hadMain: false, pinged: new Set() });

const TICK_MS = 30_000;
const OWNER_GONE_MS = 2 * 60_000; // a Pi window that has not shown a sign of life for this long is gone
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const POLL_INTERVAL_MS = 5_000;
const LOG_TAIL_BYTES = 1_500;

// ------------------------------------------------------- record I/O

function stateDir(): string {
	return join(getAgentDir(), "watchers");
}

function recordPath(id: string, ext: string): string {
	return join(stateDir(), `${id}.${ext}`);
}

function newId(): string {
	return `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function readRecord(id: string): WatchRecord | null {
	try {
		const rec = JSON.parse(fs.readFileSync(recordPath(id, "json"), "utf8")) as WatchRecord;
		return rec && typeof rec.id === "string" && typeof rec.status === "string" ? rec : null;
	} catch {
		return null;
	}
}

function listRecords(): WatchRecord[] {
	const out: WatchRecord[] = [];
	let names: string[];
	try {
		names = fs.readdirSync(stateDir());
	} catch {
		return out;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const rec = JSON.parse(fs.readFileSync(join(stateDir(), name), "utf8")) as WatchRecord;
			if (rec && typeof rec.id === "string" && typeof rec.status === "string") out.push(rec);
		} catch {
			// skip corrupt/unreadable records
		}
	}
	return out;
}

/** Atomic write: tmp file then rename over the target; direct write fallback. */
function writeRecord(rec: WatchRecord): void {
	const finalPath = recordPath(rec.id, "json");
	const tmpPath = `${finalPath}.tmp`;
	const data = JSON.stringify(rec, null, 2);
	try {
		fs.writeFileSync(tmpPath, data);
		fs.renameSync(tmpPath, finalPath); // rename-over works on Windows/NTFS
	} catch {
		try {
			fs.writeFileSync(finalPath, data);
		} catch {
			// best effort — nothing else we can do
		}
	}
}

function deleteRecordFiles(id: string): void {
	for (const ext of ["json", "json.tmp", "log", "rc", "pinged"]) {
		try {
			fs.rmSync(recordPath(id, ext), { force: true });
		} catch {
			// best effort
		}
	}
}

function isPinged(id: string): boolean {
	return shared.pinged.has(id) || fs.existsSync(recordPath(id, "pinged"));
}

/** Claims the right to deliver a ping. Only one session gets it, also across Pi windows. */
function claimPing(id: string): boolean {
	if (shared.pinged.has(id)) return false;
	try {
		fs.writeFileSync(recordPath(id, "pinged"), new Date().toISOString(), { flag: "wx" });
	} catch (err: any) {
		if (err?.code === "EEXIST") return false;
		// marker is best effort; the in-process Set still dedupes this process
	}
	shared.pinged.add(id);
	return true;
}

function releasePing(id: string): void {
	shared.pinged.delete(id);
	try {
		fs.rmSync(recordPath(id, "pinged"), { force: true });
	} catch {
		// best effort
	}
}

const alivePath = (pid: number) => join(stateDir(), `pi-${pid}.alive`);

/** Shows other Pi windows that this one is still here. A process id alone could belong to another program by now. */
function showAlive(): void {
	try {
		fs.mkdirSync(stateDir(), { recursive: true });
		fs.writeFileSync(alivePath(process.pid), "");
	} catch {
		// best effort
	}
}

function isOwnedElsewhere(rec: WatchRecord): boolean {
	if (!rec.ownerPid || rec.ownerPid === process.pid || !isAlive(rec.ownerPid)) return false;
	try {
		return Date.now() - fs.statSync(alivePath(rec.ownerPid)).mtimeMs < OWNER_GONE_MS;
	} catch {
		return false;
	}
}

// ------------------------------------------------------- helpers

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opt-in debug trail: PERSIST_WATCHER_DEBUG=1 appends to <stateDir>/debug.log. */
function debugLog(line: string): void {
	if (process.env.PERSIST_WATCHER_DEBUG !== "1") return;
	try {
		fs.mkdirSync(stateDir(), { recursive: true });
		fs.appendFileSync(join(stateDir(), "debug.log"), `${new Date().toISOString()} ${line}\n`);
	} catch {
		// best effort
	}
}

let instanceCount = 0;

function truncate(s: string | undefined, max: number): string {
	if (!s) return "";
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Read the last ~1500 bytes of a log file (open + read at offset, capped). */
function readLogTail(logPath: string | undefined, maxBytes = LOG_TAIL_BYTES): string {
	if (!logPath) return "";
	try {
		const st = fs.statSync(logPath);
		if (st.size === 0) return "";
		const start = Math.max(0, st.size - maxBytes);
		const len = Math.min(st.size, maxBytes);
		const fd = fs.openSync(logPath, "r");
		try {
			const buf = Buffer.alloc(len);
			fs.readSync(fd, buf, 0, len, start);
			return buf.toString("utf8").trim();
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return "";
	}
}

/**
 * Liveness probe. On Windows process.kill(pid, 0) throws ESRCH for a dead pid
 * and does NOT signal a live process; EPERM means the process exists but is not
 * ours (still alive).
 */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

/** Kill a process tree: win32 taskkill /F /T; posix kill the process group, fallback to the pid. */
function killTree(pid: number): void {
	if (process.platform === "win32") {
		const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
		try {
			const p = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
			p.on("error", () => {});
			p.unref();
		} catch {
			// best effort
		}
		return;
	}
	try {
		process.kill(-pid); // process group (child was spawned detached)
	} catch {
		try {
			process.kill(pid);
		} catch {
			// already gone
		}
	}
}

/** Wrap a path in bash single quotes, escaping embedded single quotes. */
function bashSingleQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Append an exit-code capture to a command: after <cmd> runs, write $? to the
 * rc file so the exit code survives pi restarts (the rc file is authoritative;
 * the shell process's own exit code is always ~0 because of the printf tail).
 * The command runs in a subshell: an `exit` or `set -e` in it must not skip the write.
 */
function appendRcWrite(command: string, rcPath: string): string {
	return `(\n${command}\n)\nprintf '%s' "$?" > ${bashSingleQuote(rcPath)}`;
}

function describeTarget(rec: WatchRecord): string {
	switch (rec.mode) {
		case "command":
			return truncate(rec.command, 80) ?? "";
		case "pid":
			return `pid ${rec.pid}`;
		case "delay":
			return `${Math.round((rec.delayMs ?? 0) / 1000)}s`;
		case "file":
			return rec.path ?? "";
		default:
			return "";
	}
}

function buildPingContent(rec: WatchRecord, note?: string): string {
	const lines: string[] = [];
	lines.push(`Watcher ${rec.id} ${rec.status}.`);
	if (rec.label) lines.push(`Label: ${rec.label}`);
	lines.push(`Mode: ${rec.mode}`);
	lines.push(`Target: ${describeTarget(rec)}`);
	if (rec.exitCode !== undefined) lines.push(`Exit code: ${rec.exitCode}`);
	if (note) lines.push(`Note: ${note}`);
	const tail = readLogTail(rec.logPath);
	if (tail) lines.push("", "--- log tail ---", tail);
	return lines.join("\n");
}

// ------------------------------------------------------- factory

export default function (pi: ExtensionAPI) {
	const instanceNo = ++instanceCount;
	debugLog(`factory: instance #${instanceNo} created`);
	// Per-factory-invocation state. `alive` goes false on this instance's
	// session_shutdown; async callbacks from a stale instance must not ping
	// (state stays un-pinged so the next session_start scan delivers).
	let alive = true;
	let tick: NodeJS.Timeout | undefined;
	const children = new Map<string, ChildProcess>(); // live child handles (alive path)
	const timers = new Map<string, NodeJS.Timeout>();
	const watchers = new Map<string, fs.FSWatcher>();
	const firing = new Set<string>(); // ids currently finalizing (dedupe concurrent completions)

	/** Only the main chat delivers pings. In a Pi without one (pi -p), the session itself does. */
	function mayPing(): boolean {
		return alive && (shared.main ? shared.main === self : !shared.hadMain);
	}

	function stopResource(id: string): void {
		const t = timers.get(id);
		if (t) {
			clearInterval(t);
			timers.delete(id);
		}
		const w = watchers.get(id);
		if (w) {
			try {
				w.close();
			} catch {
				// best effort
			}
			watchers.delete(id);
		}
		children.delete(id);
	}

	// The footer needs the ui of the live session; session_start stores it, session_shutdown clears it.
	let footerUi: { setStatus(key: string, text: string | undefined): void } | null = null;

	function updateFooter(): void {
		try {
			// Footer is best-effort; never let it break a completion path.
			if (!footerUi) return;
			const running = listRecords().filter((r) => r.status === "running").length;
			footerUi.setStatus("watcher", running > 0 ? `${running} watcher${running === 1 ? "" : "s"} running` : undefined);
		} catch {
			// ignore
		}
	}

	/** Deliver the completion ping. Returns true if delivered (or already delivered). */
	async function deliverPing(rec: WatchRecord, note?: string): Promise<boolean> {
		if (isPinged(rec.id)) {
			debugLog(`deliverPing ${rec.id}: already pinged, skip`);
			return true;
		}
		if (!mayPing()) {
			// A helper, or the copy from before a /reload or /new: the main chat's current copy does it.
			if (shared.main && shared.main !== self) return shared.main.deliverPing(rec, note);
			debugLog(`deliverPing ${rec.id}: no main chat right now (alive=${alive}), skip ping`);
			return false; // leave un-pinged; the next session start delivers
		}
		const content = buildPingContent(rec, note ?? rec.note);
		if (!claimPing(rec.id)) return true;
		try {
			await pi.sendMessage(
				{
					customType: "watcher-ping",
					content,
					display: true,
					// The command lets other extensions see where the output came from.
					details: { id: rec.id, mode: rec.mode, label: rec.label, command: rec.command, status: rec.status, exitCode: rec.exitCode },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
			debugLog(`deliverPing ${rec.id}: sendMessage ok`);
			return true;
		} catch (err: any) {
			debugLog(`deliverPing ${rec.id}: sendMessage threw: ${err?.message ?? String(err)}`);
			releasePing(rec.id); // send failed: the next look delivers it again
			return false;
		}
	}

	/** Mark a record terminal, clean up its resources, then ping. */
	async function finalize(rec: WatchRecord, status: WatchStatus, exitCode: number | undefined, note?: string): Promise<void> {
		if (firing.has(rec.id)) {
			debugLog(`finalize ${rec.id}: already firing, skip`);
			return;
		}
		firing.add(rec.id);
		try {
			// Re-read from disk: another path may have finalized or cancelled it already.
			const fresh = readRecord(rec.id) ?? rec;
			if (fresh.status !== "running") {
				debugLog(`finalize ${rec.id}: status is ${fresh.status}, skip`);
				return; // cancelled or already terminal
			}
			fresh.status = status;
			fresh.finishedAt = Date.now();
			if (exitCode !== undefined) fresh.exitCode = exitCode;
			if (note) fresh.note = note;
			writeRecord(fresh);
			stopResource(rec.id);
			updateFooter();
			await deliverPing(fresh);
		} finally {
			firing.delete(rec.id);
		}
	}

	/** Read the rc file the shell wrote; retry briefly in case it is still landing. */
	async function readRc(rcPath: string): Promise<number | undefined> {
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				const txt = fs.readFileSync(rcPath, "utf8").trim();
				if (txt !== "") {
					const n = Number.parseInt(txt, 10);
					return Number.isFinite(n) ? n : undefined;
				}
			} catch {
				// not written yet
			}
			await sleep(250);
		}
		return undefined;
	}

	/** Command-mode completion: the rc file is authoritative. */
	async function completeFromRc(rec: WatchRecord, fallbackExitCode: number | undefined, note?: string): Promise<void> {
		const code = rec.rcPath ? await readRc(rec.rcPath) : undefined;
		if (code !== undefined) {
			await finalize(rec, code === 0 ? "done" : "failed", code, note);
		} else {
			await finalize(rec, "failed", fallbackExitCode, note ?? "exit code was not recorded (the shell may have been killed)");
		}
	}

	/** Spawn a command watcher. Never waits for the command; returns immediately. */
	function spawnCommand(rec: WatchRecord, cwd: string): void {
		const shell = getShellConfig();
		// Shell-level redirection: the shell opens its own log file (exec >> log 2>&1).
		// NOTE: inherited file-handle stdio does NOT work reliably with Git Bash on Windows
		// (the child's writes to inherited fds fail); bash opening the file itself works
		// and still survives pi's exit, since the file handle belongs to the child.
		const fullCommand = `exec >> ${bashSingleQuote(rec.logPath!)} 2>&1\n${appendRcWrite(rec.command!, rec.rcPath!)}`;
		const baseOpts: SpawnOptions = {
			cwd,
			// detached on BOTH platforms: posix → process-group leader that survives
			// pi's exit; win32 → the child is isolated from the parent's console, so
			// it is not killed by CTRL_CLOSE_EVENT when pi's console closes (verified
			// empirically: attached children die with the parent on Windows).
			detached: true,
			windowsHide: true, // no console window on win32 even though detached
			stdio: ["ignore", "ignore", "ignore"],
		};
		let child: ChildProcess;
		try {
			if (shell.commandTransport === "env") {
				// Windows bash: command travels in SHELL_COMMAND_ENV_VAR (dodges the ~8KB Cygwin argv limit)
				child = spawn(shell.shell, shell.args, {
					...baseOpts,
					env: { ...process.env, [SHELL_COMMAND_ENV_VAR]: fullCommand },
				});
			} else if (shell.commandTransport === "stdin") {
				child = spawn(shell.shell, shell.args, { ...baseOpts, stdio: ["pipe", "ignore", "ignore"] });
				child.stdin?.end(fullCommand);
			} else {
				// argv transport: append the command to the shell args
				child = spawn(shell.shell, [...shell.args, fullCommand], baseOpts);
			}
		} catch (err: any) {
			void finalize(rec, "failed", undefined, `could not start shell: ${err?.message ?? String(err)}`);
			return;
		}
		if (typeof child.pid === "number") {
			children.set(rec.id, child);
			debugLog(`spawned ${rec.id}: childPid=${child.pid}`);
			const fresh = readRecord(rec.id);
			if (fresh) {
				fresh.childPid = child.pid;
				writeRecord(fresh);
			}
		}
		child.unref();
		child.on("exit", (code) => {
			children.delete(rec.id);
			const status = readRecord(rec.id)?.status;
			debugLog(`exit handler ${rec.id}: code=${code} status=${status}`);
			if (status !== "running") return; // cancelled or already finalized
			void completeFromRc(rec, code ?? undefined);
		});
		child.on("error", (err) => {
			children.delete(rec.id);
			if (readRecord(rec.id)?.status !== "running") return;
			void finalize(rec, "failed", undefined, `watcher process error: ${err.message}`);
		});
	}

	/** Re-arm a poll for a command watcher after a restart: rc file wins, else liveness. */
	function armCommandPoll(rec: WatchRecord): void {
		const timer = setInterval(() => {
			const fresh = readRecord(rec.id);
			if (!fresh || fresh.status !== "running") {
				clearInterval(timer);
				timers.delete(rec.id);
				return;
			}
			if (rec.rcPath && fs.existsSync(rec.rcPath)) {
				clearInterval(timer);
				timers.delete(rec.id);
				void completeFromRc(fresh, undefined);
				return;
			}
			if (!fresh.childPid || !isAlive(fresh.childPid)) {
				clearInterval(timer);
				timers.delete(rec.id);
				void finalize(fresh, "lost", undefined, "watched process died without recording an exit code");
			}
		}, POLL_INTERVAL_MS);
		timer.unref();
		timers.set(rec.id, timer);
	}

	/** Pid mode: poll liveness; ping when the process is gone. */
	function armPidPoll(rec: WatchRecord, note?: string): void {
		if (!isAlive(rec.pid!)) {
			void finalize(rec, "done", undefined, note ?? `watched process ${rec.pid} exited`);
			return;
		}
		const timer = setInterval(() => {
			const fresh = readRecord(rec.id);
			if (!fresh || fresh.status !== "running") {
				clearInterval(timer);
				timers.delete(rec.id);
				return;
			}
			if (!isAlive(rec.pid!)) {
				clearInterval(timer);
				timers.delete(rec.id);
				void finalize(fresh, "done", undefined, note ?? `watched process ${rec.pid} exited`);
			}
		}, POLL_INTERVAL_MS);
		timer.unref();
		timers.set(rec.id, timer);
	}

	/** Delay mode: setTimeout for the remaining time; a past dueAt fires immediately. */
	function armDelay(rec: WatchRecord, note?: string): void {
		const dueAt = rec.dueAt ?? Date.now() + (rec.delayMs ?? 0);
		const remaining = Math.max(0, dueAt - Date.now());
		const timer = setTimeout(() => {
			timers.delete(rec.id);
			const fresh = readRecord(rec.id);
			if (!fresh || fresh.status !== "running") return;
			void finalize(fresh, "done", undefined, note);
		}, remaining);
		timer.unref();
		timers.set(rec.id, timer);
	}

	/** File mode: watch the directory; ping on the first matching create/change. */
	function armFileWatch(rec: WatchRecord): void {
		const dir = dirname(rec.path!);
		const target = basename(rec.path!);
		if (!fs.existsSync(dir)) {
			void finalize(rec, "failed", undefined, `directory does not exist: ${dir}`);
			return;
		}
		let w: fs.FSWatcher;
		try {
			w = fs.watch(dir, (_event, filename) => {
				if (!filename || filename !== target) return;
				const fresh = readRecord(rec.id);
				if (!fresh || fresh.status !== "running") return;
				void finalize(fresh, "done", undefined, `file ${rec.path} was created or changed`);
			});
		} catch (err: any) {
			void finalize(rec, "failed", undefined, `cannot watch ${dir}: ${err?.message ?? String(err)}`);
			return;
		}
		try {
			w.unref();
		} catch {
			// older Node may not have unref on FSWatcher
		}
		watchers.set(rec.id, w);
	}

	/** Resume a "running" record after a restart (or first attach). */
	async function resumeWatcher(rec: WatchRecord): Promise<void> {
		switch (rec.mode) {
			case "command": {
				if (rec.rcPath && fs.existsSync(rec.rcPath)) {
					await completeFromRc(rec, undefined, "finished while pi was not running (recovered after restart)");
					return;
				}
				if (!rec.childPid || !isAlive(rec.childPid)) {
					await finalize(rec, "lost", undefined, "watched process died without recording an exit code (pi may have exited first)");
					return;
				}
				armCommandPoll(rec);
				return;
			}
			case "pid": {
				if (typeof rec.pid !== "number") {
					await finalize(rec, "failed", undefined, "record has no pid");
					return;
				}
				armPidPoll(rec);
				return;
			}
			case "delay": {
				armDelay(rec, (rec.dueAt ?? Infinity) <= Date.now() ? "delay elapsed while pi was not running" : undefined);
				return;
			}
			case "file": {
				if (!rec.path) {
					await finalize(rec, "failed", undefined, "record has no path");
					return;
				}
				armFileWatch(rec);
				return;
			}
			default:
				await finalize(rec, "failed", undefined, `unknown mode: ${String((rec as WatchRecord).mode)}`);
		}
	}

	const self: Host = { spawnCommand, armPidPoll, armDelay, armFileWatch, stopResource, updateFooter, deliverPing };

	/** This process's own watchers that nobody looks after, or whose ping did not go out: a safety net. */
	async function lookAfterOwn(): Promise<void> {
		for (const rec of listRecords()) {
			if (rec.ownerPid !== process.pid || rec.status === "cancelled" || firing.has(rec.id)) continue;
			if (rec.status !== "running") {
				if (!isPinged(rec.id)) await deliverPing(rec);
			} else if (!children.has(rec.id) && !timers.has(rec.id) && !watchers.has(rec.id)) await resumeWatcher(rec);
		}
	}

	// ------------------------------------------------ lifecycle

	pi.on("session_start", async (_event, ctx) => {
		alive = true;
		debugLog(`session_start: instance #${instanceNo} alive, main=${ctx.hasUI}`);
		// Helpers and pi -p leave the watchers of others alone: their pings are for the main chat.
		if (!ctx.hasUI) return;
		shared.main = self;
		shared.hadMain = true;
		footerUi = ctx.ui;
		showAlive();
		clearInterval(tick);
		tick = setInterval(() => {
			showAlive();
			void lookAfterOwn();
		}, TICK_MS);
		tick.unref();

		try {
			fs.mkdirSync(stateDir(), { recursive: true });
		} catch {
			// ignore
		}

		// Idempotence: if session_start somehow fires twice for this instance,
		// drop the previous timers/watchers first.
		for (const t of timers.values()) clearInterval(t);
		timers.clear();
		for (const w of watchers.values()) {
			try {
				w.close();
			} catch {
				// ignore
			}
		}
		watchers.clear();

		// Prune records finished more than 7 days ago.
		const cutoff = Date.now() - PRUNE_AFTER_MS;
		for (const rec of listRecords()) {
			if (rec.finishedAt && rec.finishedAt < cutoff) deleteRecordFiles(rec.id);
		}
		try {
			for (const name of fs.readdirSync(stateDir())) {
				const pid = Number(/^pi-(\d+)\.alive$/.exec(name)?.[1]);
				if (pid && pid !== process.pid && !isAlive(pid)) fs.rmSync(join(stateDir(), name), { force: true });
			}
		} catch {
			// best effort
		}

		// Scan + re-attach.
		for (const rec of listRecords()) {
			if (isOwnedElsewhere(rec)) continue; // another Pi window is open and will tell its own chat
			if (rec.status === "running") {
				rec.ownerPid = process.pid;
				writeRecord(rec);
				await resumeWatcher(rec);
			} else if (rec.status !== "cancelled" && !isPinged(rec.id)) {
				// Terminal but never pinged (pi was down when it finished): ping now.
				await deliverPing(rec, "finished while pi was not running");
			}
		}
		updateFooter();
	});

	pi.on("session_shutdown", async (event) => {
		debugLog(`session_shutdown: instance #${instanceNo}`);
		alive = false;
		if (shared.main === self) shared.main = undefined;
		footerUi = null;
		clearInterval(tick);
		for (const t of timers.values()) {
			try {
				clearInterval(t);
			} catch {
				// ignore
			}
		}
		timers.clear();
		for (const w of watchers.values()) {
			try {
				w.close();
			} catch {
				// ignore
			}
		}
		watchers.clear();
		// Deliberately do NOT kill or unregister child processes: watchers must
		// survive pi exit. Their exit handlers hand the ping to the main chat's next
		// copy; without one, the next session_start scan delivers.
		if (event.reason === "quit" && shared.hadMain && !shared.main) {
			try {
				fs.rmSync(alivePath(process.pid), { force: true });
			} catch {
				// best effort
			}
		}
	});

	// ------------------------------------------------ tools

	pi.registerTool({
		name: "watch_start",
		label: "Watch Start",
		description:
			"Start a background watcher that SURVIVES pi exiting/restarting and pings you automatically " +
			"(a watcher-ping message) when it finishes. Modes: command (shell command; exit code captured across restarts), " +
			"pid (wait for a process to exit), delay (wait N seconds), file (wait for a file to be created or changed). " +
			"Returns immediately — never waits for the watched thing. For jobs that only need to outlive the current turn, prefer bg_run if you have that tool.",
		promptSnippet: "Start a restart-surviving watcher (command/pid/delay/file) that pings when it finishes",
		promptGuidelines: [
			"Use watch_start when you want a long-running thing to survive pi restarts and be woken with the result when it finishes; if you have a bg_run tool, use that for jobs that only need to outlive the current turn.",
			"watch_start returns immediately with a watcher id — you will be pinged automatically (watcher-ping message) when it finishes; never poll or wait for the result yourself.",
			"Use watch_list to inspect watchers started with watch_start, and watch_cancel to stop one.",
		],
		parameters: Type.Object({
			mode: Type.Optional(StringEnum(["command", "pid", "delay", "file"] as const)),
			command: Type.Optional(Type.String({ description: "Shell command to run in the background (mode: command)." })),
			pid: Type.Optional(Type.Number({ description: "Process id to watch until it exits (mode: pid)." })),
			seconds: Type.Optional(Type.Number({ description: "How many seconds to wait (mode: delay)." })),
			path: Type.Optional(Type.String({ description: "File path to watch for create/change (mode: file)." })),
			label: Type.Optional(Type.String({ description: "Short human-readable label for this watcher." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const mode: WatchMode | undefined =
				(params.mode as WatchMode | undefined) ??
				(params.command ? "command" : typeof params.pid === "number" ? "pid" : typeof params.seconds === "number" ? "delay" : params.path ? "file" : undefined);
			if (!mode) {
				return {
					content: [{ type: "text", text: "watch_start: could not infer a mode. Provide mode plus one of: command (string), pid (number), seconds (number), path (string)." }],
					details: { error: "no-mode" },
					isError: true,
				};
			}
			if (mode === "command" && (!params.command || !params.command.trim())) {
				return { content: [{ type: "text", text: "watch_start: mode 'command' requires a non-empty 'command' string." }], details: { error: "missing-command" }, isError: true };
			}
			if (mode === "pid" && (typeof params.pid !== "number" || !Number.isFinite(params.pid) || params.pid <= 0)) {
				return { content: [{ type: "text", text: "watch_start: mode 'pid' requires a positive numeric 'pid'." }], details: { error: "missing-pid" }, isError: true };
			}
			if (mode === "delay" && (typeof params.seconds !== "number" || !Number.isFinite(params.seconds) || params.seconds <= 0)) {
				return { content: [{ type: "text", text: "watch_start: mode 'delay' requires a positive numeric 'seconds'." }], details: { error: "missing-seconds" }, isError: true };
			}
			if (mode === "file" && (!params.path || !params.path.trim())) {
				return { content: [{ type: "text", text: "watch_start: mode 'file' requires a non-empty 'path' string." }], details: { error: "missing-path" }, isError: true };
			}

			try {
				fs.mkdirSync(stateDir(), { recursive: true });
			} catch {
				// ignore
			}

			const id = newId();
			const rec: WatchRecord = { id, mode, label: params.label, startedAt: Date.now(), status: "running", ownerPid: process.pid };
			// A helper is gone when its watcher finishes, so the main chat's copy looks after it.
			const host = shared.main ?? self;
			const who = host === self ? "You" : "The main chat, not you,";

			switch (mode) {
				case "command": {
					rec.command = params.command!.trim();
					rec.logPath = recordPath(id, "log");
					rec.rcPath = recordPath(id, "rc");
					writeRecord(rec);
					host.spawnCommand(rec, ctx.cwd);
					break;
				}
				case "pid": {
					rec.pid = params.pid!;
					writeRecord(rec);
					host.armPidPoll(rec);
					break;
				}
				case "delay": {
					rec.delayMs = Math.round(params.seconds! * 1000);
					rec.dueAt = Date.now() + rec.delayMs;
					writeRecord(rec);
					host.armDelay(rec);
					break;
				}
				case "file": {
					rec.path = params.path!;
					writeRecord(rec);
					host.armFileWatch(rec);
					break;
				}
			}

			const after = readRecord(id);
			if (after?.status === "failed") {
				return {
					content: [{ type: "text", text: `watch_start: could not start the ${mode} watcher: ${after.note ?? "unknown error"}. Record ${id} was marked failed; a watcher-ping was queued.` }],
					details: { id, mode, status: after.status },
					isError: true,
				};
			}
			if (after && after.status !== "running") {
				return {
					content: [{ type: "text", text: `Started ${id} (${mode}), but it has already finished (${after.status}) — ${host === self ? "you" : "the main chat, not you,"} will be pinged with the result. Do not poll.` }],
					details: { id, mode, status: after.status },
				};
			}

			host.updateFooter();
			return {
				content: [
					{
						type: "text",
						text: `Started ${id}. ${who} will be pinged when it finishes — do not poll. watch_list inspects, watch_cancel stops.${host === self ? "" : " Mention this watcher in your report."}`,
					},
				],
				details: { id, mode, label: params.label },
			};
		},
	});

	pi.registerTool({
		name: "watch_list",
		label: "Watch List",
		description: "List persistent watchers (they survive pi restarts): id, mode, target, status, exit code, and timestamps.",
		promptGuidelines: ["Use watch_list to see the id, mode, status, and exit code of the persistent watchers started with watch_start."],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			const recs = listRecords();
			if (recs.length === 0) {
				return { content: [{ type: "text", text: "No watchers." }], details: { watchers: [] } };
			}
			const lines = recs.map((r) => {
				const parts = [r.id, r.mode, truncate(describeTarget(r), 60), r.status];
				if (r.exitCode !== undefined) parts.push(`exit=${r.exitCode}`);
				parts.push(`started=${new Date(r.startedAt).toISOString()}`);
				if (r.finishedAt) parts.push(`finished=${new Date(r.finishedAt).toISOString()}`);
				if (r.label) parts.push(`label=${r.label}`);
				return parts.join(" | ");
			});
			return { content: [{ type: "text", text: lines.join("\n") }], details: { watchers: recs } };
		},
	});

	pi.registerTool({
		name: "watch_cancel",
		label: "Watch Cancel",
		description: "Cancel a persistent watcher by id. A command watcher's process tree is killed. A pid watcher only stops watching, unless kill is true.",
		promptGuidelines: ["Use watch_cancel to stop a watcher started with watch_start; it kills the command it started, but leaves a process it only watched (mode pid) running unless you pass kill: true."],
		parameters: Type.Object({
			id: Type.String({ description: "Watcher id returned by watch_start." }),
			kill: Type.Optional(Type.Boolean({ description: "Also kill the process. Default: true for command watchers, false for pid watchers." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const rec = readRecord(params.id);
			if (!rec) {
				return { content: [{ type: "text", text: `No watcher with id ${params.id}. Use watch_list to see ids.` }], details: { id: params.id }, isError: true };
			}
			if (rec.status !== "running") {
				return { content: [{ type: "text", text: `Watcher ${params.id} is already ${rec.status}; nothing to cancel.` }], details: { id: params.id, status: rec.status } };
			}
			rec.status = "cancelled";
			rec.finishedAt = Date.now();
			rec.note = "cancelled by watch_cancel";
			writeRecord(rec);
			const host = shared.main ?? self;
			host.stopResource(rec.id);
			stopResource(rec.id);
			const pid = rec.mode === "pid" ? rec.pid : rec.childPid;
			const kill = params.kill ?? rec.mode === "command"; // a watched process was not started here
			const killed = kill && typeof pid === "number" && pid > 0;
			if (killed) killTree(pid);
			host.updateFooter();
			return { content: [{ type: "text", text: `Cancelled ${params.id}.${rec.mode === "pid" && !killed ? ` Process ${pid} was left running.` : ""}` }], details: { id: params.id, status: "cancelled" } };
		},
	});

	// ------------------------------------------------ optional TUI renderer

	pi.registerMessageRenderer("watcher-ping", (message, { outputPad }, theme) => {
		const details = message.details as { status?: WatchStatus } | undefined;
		const status = details?.status ?? "?";
		const color = status === "done" ? "success" : status === "failed" || status === "lost" ? "error" : "warning";
		const prefix = theme.fg(color, `[watcher ${status}]`);
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${prefix} ${message.content}`, 0, 0));
		return box;
	});
}