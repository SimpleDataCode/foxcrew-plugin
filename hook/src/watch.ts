// The «alive» watcher (T-175, plugin only): tells the service which FoxCrew sessions of this
// computer are open, so a seat's card can tell an open, free session from a closed one. It is
// not a turn and not a message to a session: no model is woken and no tokens are spent.
//
// One watcher per computer, a background node process:
// - started by the plugin's SessionStart hook and, when it is not running, by the Stop hook
//   (ensureWatcher), so sessions already open pick a new plugin up on their next turn;
// - every 30 s it reads Claude Code's files of running sessions, ~/.claude/sessions/<pid>.json
//   (pid, sessionId, name, who gave it, status busy or idle, startedAt), and keeps the sessions whose process
//   is alive (kill -0, and a start time that matches, so a reused pid does not count);
// - only sessions that have called a FoxCrew tool count (the rule of T-091, the same as for the
//   batches): every other session of the computer is dropped before anything is built, so its
//   name, pid and status never leave the computer and are never written anywhere;
// - every 5 minutes, and at most once a minute when a session opens, closes or turns busy or
//   idle, it sends POST /api/hook/alive with each session's id, name and state; a session whose
//   process ended goes once as closed;
// - a failed request is simply skipped: nothing is queued or sent again;
// - what it last told the service to be open it also keeps in state/watch-open.json, so that the
//   watcher after it says closed what closed in between (T-301);
// - it ends by itself once no FoxCrew session is open for two scans in a row, when another
//   watcher (a newer plugin, another key) has taken its lock, when its own files are gone (the
//   plugin was updated or removed), or after a 401 (the key is refused) — so no process is left
//   behind a closed or crashed session.
// It prints nothing (stdio is closed) and writes only error codes to hook.log, never a name.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT } from "./batch.ts";
import { foxcrewHome, isObject, pluginSetup, type PluginSetup } from "./config.ts";
import { fingerprint } from "./send.ts";
import { Store } from "./store.ts";
import { givenName, sourcesOf } from "./transcript.ts";
import { safeWireValue, sessionName, uuid } from "./values.ts";

export const ALIVE_ENDPOINT = "/api/hook/alive";
export const SCAN_MS = 30_000;
export const SEND_MS = 5 * 60_000;
export const CHANGE_GAP_MS = 60_000;
/** Scans in a row without an open FoxCrew session before the watcher ends. */
export const EMPTY_SCANS = 2;
const TIMEOUT_MS = 5_000;
/** A process counts as the session's when it started within this of the file's startedAt. */
const START_SLACK_MS = 60_000;

const WATCH_BIN = fileURLToPath(new URL("../bin/foxcrew-watch.mjs", import.meta.url));
const SELF = fileURLToPath(import.meta.url);

export type AliveState = "busy" | "idle" | "closed";
/** What a session file says, the fields the watcher reads and nothing else. The name only when a person gave it. */
export type SessionFile = { pid: number; sessionId: string; name: string | null; status: "busy" | "idle"; startedAt: number | null };
export type AliveEntry = { session_id: string; session_name: string | null; state: AliveState };
export type AliveBody = { v: 1; client: string; sent_at: string; sessions: AliveEntry[] };

/** Claude Code's folder of running sessions: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function sessionsDir(env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
}

/** The session files of the folder, the six fields only; a file of another shape is skipped. */
export function readSessionFiles(dir: string): SessionFile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => /^\d{1,10}\.json$/.test(f));
  } catch {
    return [];
  }
  const out: SessionFile[] = [];
  for (const f of names) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch {
      continue;
    }
    if (typeof data !== "object" || data === null) continue;
    const d = data as Record<string, unknown>;
    const pid = typeof d.pid === "number" && Number.isInteger(d.pid) && d.pid > 1 ? d.pid : null;
    const sessionId = uuid(d.sessionId);
    if (!pid || !sessionId) continue;
    out.push({
      pid,
      sessionId: sessionId.toLowerCase(),
      // A title Claude Code itself makes is of the words of the conversation; it says «auto» of it (T-333).
      name: d.nameSource === "user" ? sessionName(d.name) : null,
      // Busy with a turn; anything else (idle, or a state a newer Claude Code adds) counts as free.
      status: d.status === "busy" ? "busy" : "idle",
      startedAt: typeof d.startedAt === "number" && Number.isFinite(d.startedAt) ? d.startedAt : null,
    });
  }
  return out;
}

/** When a process started, by `ps -o lstart=` (the start time only, never its command line); null if unknown. */
export function processStart(pid: number): number | null {
  if (process.platform === "win32") return null;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/bin:/usr/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"], timeout: 2_000 });
    const ms = Date.parse(out.trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** The process runs and, when both are known, started when the file says (a reused pid does not count). */
export function processAlive(pid: number, startedAt: number | null, start: (pid: number) => number | null = processStart): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    // Gone, or (EPERM) a process of another user — not one of ours.
    return false;
  }
  if (startedAt === null) return true;
  const started = start(pid);
  return started === null || Math.abs(started - startedAt) <= START_SLACK_MS;
}

/** The sessions that have called a FoxCrew tool under this key, as the counting hook marked them. */
export function foxcrewSessions(store: Store, keyVar: string): Set<string> {
  const out = new Set<string>();
  for (const log of Object.values(store.readLogs())) {
    if (log && log.project === keyVar && log.foxcrew && !log.agentId && typeof log.sessionId === "string") out.add(log.sessionId.toLowerCase());
  }
  return out;
}

/**
 * The open FoxCrew sessions: a file of a session that has called FoxCrew, whose process is alive.
 * Every other session is dropped here, first, before anything about it is kept.
 */
export function openSessions(files: SessionFile[], foxcrew: Set<string>, alive: (f: SessionFile) => boolean): Map<string, { name: string | null; state: "busy" | "idle" }> {
  const out = new Map<string, { name: string | null; state: "busy" | "idle" }>();
  for (const f of files) {
    if (!foxcrew.has(f.sessionId)) continue;
    if (!alive(f)) continue;
    const known = out.get(f.sessionId);
    // One session in two processes (opened twice): busy wins.
    if (!known || (f.status === "busy" && known.state === "idle")) out.set(f.sessionId, { name: f.name ?? known?.name ?? null, state: f.status });
  }
  return out;
}

/** The files without the names Claude Code gave to branches: of those too it says that a person gave them (T-333). */
export function withGivenNames(files: SessionFile[], store: Store): SessionFile[] {
  if (files.every((f) => givenName(f.name, undefined) === f.name)) return files;
  const sources = sourcesOf(Object.values(store.readLogs()));
  return files.map((f) => ({ ...f, name: givenName(f.name, sources.get(f.sessionId)) }));
}

/** The request body: only the listed fields, every value checked like the batches' (values.ts). */
export function aliveBody(entries: AliveEntry[], now: Date): AliveBody {
  const sessions = entries
    .map((e) => ({ session_id: e.session_id, session_name: e.session_name, state: e.state }))
    .filter((e) => uuid(e.session_id) && (e.session_name === null || sessionName(e.session_name)) && ["busy", "idle", "closed"].includes(e.state))
    .filter((e) => Object.values(e).every(safeWireValue));
  return { v: 1, client: CLIENT, sent_at: now.toISOString(), sessions };
}

export type SendResult = "sent" | "unauthorized" | "failed";

export async function sendAlive(url: string, key: string, body: AliveBody): Promise<SendResult> {
  try {
    const res = await fetch(url + ALIVE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      // A redirect is not an answer of this endpoint: the body goes to no other address.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401) return "unauthorized";
    return res.status === 200 ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

export type WatcherDeps = {
  /** How often a signal goes anyway, and the least time between two signals on a change. */
  sendMs?: number;
  gapMs?: number;
  now: () => number;
  files: () => SessionFile[];
  alive: (f: SessionFile) => boolean;
  foxcrew: () => Set<string>;
  send: (body: AliveBody) => Promise<SendResult>;
  /** The sessions the watcher before this one told to be open, with their names. */
  told?: Map<string, string | null>;
  /** Keeps what the service was just told to be open. */
  keep?: (open: Map<string, string | null>) => void;
};

/** One scan of the watcher; `stop` once there is nothing to watch or the key is refused. */
export class Watcher {
  private open = new Map<string, { name: string | null; state: "busy" | "idle" }>();
  private closed = new Map<string, string | null>();
  private lastSent = Number.NEGATIVE_INFINITY;
  private changed = false;
  private empty = 0;
  private readonly deps: WatcherDeps;
  constructor(deps: WatcherDeps) {
    this.deps = deps;
    // As if this watcher had seen them itself: what is not open any more is said closed.
    for (const [id, name] of deps.told ?? []) this.open.set(id, { name, state: "idle" });
  }

  async scan(): Promise<"go" | "stop" | "unauthorized"> {
    const now = this.deps.now();
    const fresh = openSessions(this.deps.files(), this.deps.foxcrew(), this.deps.alive);
    for (const [id, s] of this.open) {
      if (!fresh.has(id)) {
        this.closed.set(id, s.name);
        this.changed = true;
      }
    }
    for (const [id, s] of fresh) {
      const was = this.open.get(id);
      if (!was || was.state !== s.state) this.changed = true;
      this.closed.delete(id);
    }
    this.open = fresh;
    const sendMs = this.deps.sendMs ?? SEND_MS;
    const gapMs = this.deps.gapMs ?? CHANGE_GAP_MS;
    // Also when the clock went back: else nothing would be said until it catches up (T-301).
    const since = Math.abs(now - this.lastSent);
    const due = since >= sendMs || (this.changed && since >= gapMs);
    if (due && (fresh.size > 0 || this.closed.size > 0)) {
      const entries: AliveEntry[] = [
        ...[...fresh].map(([id, s]) => ({ session_id: id, session_name: s.name, state: s.state as AliveState })),
        ...[...this.closed].map(([id, name]) => ({ session_id: id, session_name: name, state: "closed" as const })),
      ];
      const result = await this.deps.send(aliveBody(entries, new Date(now)));
      if (result === "unauthorized") return "unauthorized";
      if (result === "sent") this.deps.keep?.(new Map([...fresh].map(([id, s]) => [id, s.name])));
      // Sent or not, this round is over: nothing is queued; a closed session is said once.
      this.lastSent = now;
      this.changed = false;
      this.closed.clear();
    }
    this.empty = fresh.size === 0 && this.closed.size === 0 ? this.empty + 1 : 0;
    return this.empty >= EMPTY_SCANS ? "stop" : "go";
  }
}

// ---------------------------------------------------------------- the lock: one watcher per computer

export type WatchLock = { pid: number; startedAt: number; client: string; fp: string };

function lockPath(home: string): string {
  return join(home, "state", "watch.json");
}

export function readLock(home: string): WatchLock | null {
  try {
    const d = JSON.parse(readFileSync(lockPath(home), "utf8")) as Partial<WatchLock>;
    return typeof d.pid === "number" && typeof d.startedAt === "number" && typeof d.client === "string" && typeof d.fp === "string" ? (d as WatchLock) : null;
  } catch {
    return null;
  }
}

/** The version in «foxcrew-hook/1.2.3» is this one's or a later one. */
function notOlder(client: string): boolean {
  const parts = (c: string) => /^foxcrew-hook\/(\d+)\.(\d+)\.(\d+)$/.exec(c)?.slice(1).map(Number);
  const [theirs, own] = [parts(client), parts(CLIENT)];
  if (!theirs || !own) return false;
  const differs = own.findIndex((n, i) => n !== theirs[i]);
  return differs < 0 || (theirs[differs] ?? 0) > (own[differs] ?? 0);
}

/**
 * The lock names a running watcher of this key and of this plugin version or a newer one. Up to
 * 0.6.0 a watcher gave way to any other version: a session opened before an update takes the lock
 * from the newer watcher on its turn, and a session of the new version takes it back.
 */
export function lockHeld(lock: WatchLock | null, fp: string, alive: (pid: number, startedAt: number) => boolean = processAlive): boolean {
  return lock !== null && notOlder(lock.client) && lock.fp === fp && alive(lock.pid, lock.startedAt);
}

// ---------------------------------------------------------------- what the service was told, for the next watcher

/** Older than this it says nothing: the service has counted those sessions as closed itself. */
const TOLD_MS = 2 * SEND_MS;

function toldPath(home: string): string {
  return join(home, "state", "watch-open.json");
}

/** What the watcher before this one told to be open: with this key, from this folder of session files. */
export function readTold(home: string, fp: string, dir: string, now: number): Map<string, string | null> {
  const told = new Map<string, string | null>();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(toldPath(home), "utf8"));
  } catch {
    return told;
  }
  if (!isObject(data) || data.fp !== fp || data.dir !== dir || typeof data.at !== "number" || !(Math.abs(now - data.at) <= TOLD_MS) || !Array.isArray(data.sessions)) return told;
  for (const s of data.sessions as unknown[]) {
    const id = isObject(s) ? uuid(s.id) : null;
    // Not `name`: a watcher before 0.8.0 kept there whatever name the session had.
    if (id) told.set(id, sessionName((s as { given?: unknown }).given));
  }
  return told;
}

export function writeTold(store: Store, fp: string, dir: string, now: number, open: Map<string, string | null>): void {
  store.writeState("watch-open.json", { fp, dir, at: now, sessions: [...open].map(([id, given]) => ({ id, given })) });
}

/** Only these variables reach the watcher: where to send, the key, where the files are. */
function watcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "FOXCREW_PLUGIN", "FOXCREW_URL", "FOXCREW_HOME", "CLAUDE_PLUGIN_OPTION_KEY", "CLAUDE_PLUGIN_DATA", "CLAUDE_CONFIG_DIR", "FOXCREW_WATCH_SCAN_MS"];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/**
 * Starts the watcher when a FoxCrew session is open, unless one of this key and version, or newer, runs or the
 * key was refused (a 401 of a batch or of a signal). Returns whether it started one. Called by
 * SessionStart and by every Stop.
 */
export function ensureWatcher(
  env: NodeJS.ProcessEnv,
  start: (env: NodeJS.ProcessEnv) => void = (e) => {
    const child = spawn(process.execPath, [WATCH_BIN, "run"], { detached: true, stdio: "ignore", env: watcherEnv(e), cwd: homedir(), windowsHide: true });
    child.unref();
  },
  alive: (f: SessionFile) => boolean = (f) => processAlive(f.pid, f.startedAt),
): boolean {
  const plugin = pluginSetup(env);
  if (!plugin) return false;
  const home = foxcrewHome(env);
  const key = plugin.keys[plugin.keyVar] ?? "";
  const fp = fingerprint(plugin.config.url, key);
  const store = new Store(home);
  if (store.blockedFingerprint(plugin.keyVar) === fp) return false;
  if (lockHeld(readLock(home), fp)) return false;
  // Nothing to watch yet (a new session that has not called FoxCrew): a later Stop starts it.
  if (openSessions(readSessionFiles(sessionsDir(env)), foxcrewSessions(store, plugin.keyVar), alive).size === 0) return false;
  start(env);
  return true;
}

/** The watcher itself: takes the lock and scans until there is nothing to watch. */
export async function runWatcher(env: NodeJS.ProcessEnv): Promise<void> {
  const plugin: PluginSetup | null = pluginSetup(env);
  if (!plugin) return;
  const home = foxcrewHome(env);
  const store = new Store(home);
  store.ensure();
  const key = plugin.keys[plugin.keyVar] ?? "";
  const fp = fingerprint(plugin.config.url, key);
  if (store.blockedFingerprint(plugin.keyVar) === fp) return;
  // Another watcher of this key and version, or a newer one, runs already: this one is not needed.
  const held = readLock(home);
  if (held && held.pid !== process.pid && lockHeld(held, fp)) return;
  const me: WatchLock = { pid: process.pid, startedAt: processStart(process.pid) ?? Date.now(), client: CLIENT, fp };
  store.writeState("watch.json", me);

  const dir = sessionsDir(env);
  // FOXCREW_WATCH_SCAN_MS exists only for the tests: a faster scan, and the signals paced to it.
  const fast = Number(env.FOXCREW_WATCH_SCAN_MS) > 0 ? Number(env.FOXCREW_WATCH_SCAN_MS) : null;
  const scanMs = fast ?? SCAN_MS;
  const watcher = new Watcher({
    ...(fast ? { sendMs: fast * 10, gapMs: fast } : {}),
    now: () => Date.now(),
    files: () => withGivenNames(readSessionFiles(dir), store),
    alive: (f) => processAlive(f.pid, f.startedAt),
    foxcrew: () => foxcrewSessions(store, plugin.keyVar),
    send: (body) => sendAlive(plugin.config.url, key, body),
    told: readTold(home, fp, dir, Date.now()),
    keep: (open) => writeTold(store, fp, dir, Date.now(), open),
  });
  for (;;) {
    // Taken over by a newer watcher, or the plugin's files are gone: end.
    if (readLock(home)?.pid !== process.pid || !existsSync(SELF)) return;
    let step: "go" | "stop" | "unauthorized";
    try {
      step = await watcher.scan();
    } catch (err) {
      store.logError("watch_failed", err instanceof Error ? err.name : "-");
      step = "go";
    }
    if (step === "unauthorized") {
      store.setBlocked(plugin.keyVar, fp);
      break;
    }
    if (step === "stop") break;
    await new Promise((r) => setTimeout(r, scanMs));
  }
  if (readLock(home)?.pid === process.pid) {
    try {
      writeFileSync(lockPath(home), "{}", { mode: 0o600 });
    } catch {
      // Nothing to release.
    }
  }
}

export async function main(mode: string | undefined): Promise<void> {
  const env = process.env;
  try {
    if (mode === "run") await runWatcher(env);
    else ensureWatcher(env);
  } catch (err) {
    new Store(foxcrewHome(env)).logError(mode === "run" ? "watch_failed" : "watch_start_failed", err instanceof Error ? err.name : "-");
  }
}
