// Files the hook keeps in ~/.foxcrew: read offsets of the logs it knows, the queue of items
// waiting to be sent (one per project folder), the lock, the 401 marks and the error log, and
// inbox/: what each run was started for, until a run that holds the lock has done it (T-280).
// Under the plugin (T-091) also pending/<queue>/: rows of sessions that have not called a FoxCrew
// tool yet, one file per session, never sent unless the session does, forgotten after 7 days.

import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Item } from "./batch.ts";
import { HookError, isObject } from "./config.ts";
import { parseSessionKey, type SessionKey } from "./owner.ts";
import { parseLogState, type LogState } from "./transcript.ts";
import { KEY_VAR, PLUGIN_PREFIX, UUID } from "./values.ts";

const LOCK_STALE_MS = 60_000;
/** A log nothing was read of for this long is forgotten; so are held rows and another key's queue. */
export const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A lock taken over stays aside this long: while it is there, nobody can take it over again. */
const TAKEN_KEEP_MS = 24 * 60 * 60 * 1000;
/** A half-written file of a run that died is removed after this. */
const TMP_KEEP_MS = 60 * 60 * 1000;
/** Stands in state/keys.json for a key that may have been there and is not known. */
const UNKNOWN_KEY = `${PLUGIN_PREFIX}${"0".repeat(16)}`;
/** state/sessions.json remembers the key of this many sessions. */
export const MAX_SESSIONS = 500;
/** A number of a request no clock shows (the last date there is); a file with such a name is none of ours. */
const MAX_NUMBER = 8.64e15;
/** A time of the clock counts for ages once the clock has gone on from it for this long. */
const CLOCK_STEADY_MS = 24 * 60 * 60 * 1000;
/** hook.log at this size becomes hook.log.1, over the one before. */
export const HOOK_LOG_MAX_BYTES = 1024 * 1024;

/** A row of the queue; `refused` never leaves the computer (send.ts). */
export type Queued = Item & { refused?: Refused };
/** Runs in which the service took other rows and not this one, since when, and the last try. */
export type Refused = { runs: number; since: string | null; last: string };

export class Store {
  readonly home: string;
  /** What this run wrote into the lock; null while it holds none. */
  private token: string | null = null;
  /** The time ages are counted at (confirmClock); null: the clock's own. */
  private steady: number | null = null;

  constructor(home: string) {
    this.home = home;
  }

  private path(...parts: string[]): string {
    return join(this.home, ...parts);
  }

  ensure(): void {
    for (const dir of ["spool", "state", "pending", "inbox"]) this.makeFolder(dir);
  }

  private makeFolder(...parts: string[]): void {
    this.attempt(parts, "folder", () => mkdirSync(this.path(...parts), { recursive: true, mode: 0o700 }));
  }

  // --- The hook's own files (T-301). Something else in the place of one, or one without rights, does
  // not stop the run: it is put right, or left with a line in hook.log, and the rest is done.

  /** What was said to be stuck in this run: one line for each. */
  private readonly stuck = new Set<string>();
  /** What stood in the place of one of them and was removed. */
  private readonly removed = new Set<string>();

  /** Does something with one of the hook's own files or folders; false when that cannot be done. */
  private attempt(parts: string[], kind: "file" | "folder", act: () => void): boolean {
    try {
      act();
      return true;
    } catch (first) {
      let err = first;
      const name = parts.join("/");
      const done = putRight(this.path(...parts), kind);
      if (done === "removed") this.removed.add(name);
      if (done) {
        try {
          act();
          this.logError(`${kind}_put_right`, name);
          return true;
        } catch (second) {
          err = second;
        }
      }
      if (!this.stuck.has(name)) this.logError(`${kind}_stuck`, `${name} ${err instanceof Error && "code" in err ? String(err.code) : "-"}`);
      this.stuck.add(name);
      return false;
    }
  }

  private remove(...parts: string[]): boolean {
    return this.attempt(parts, "file", () => rmSync(this.path(...parts), { recursive: true, force: true }));
  }

  /** What is in one of the hook's own files; null when it is not there or cannot be read. */
  private readOwn(...parts: string[]): Buffer | null {
    let raw: Buffer | null = null;
    this.attempt(parts, "file", () => {
      try {
        raw = readFileSync(this.path(...parts));
      } catch (err) {
        if (!(err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR"))) throw err;
      }
    });
    return raw;
  }

  /** A file of state/: undefined when there is none, null when what is there is no JSON. */
  private readState(name: string): unknown {
    const raw = this.readOwn("state", name);
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      return null;
    }
  }

  writeState(name: string, data: unknown): boolean {
    return this.attempt(["state", name], "file", () => writeFileAtomic(this.path("state", name), JSON.stringify(data)));
  }

  /**
   * One run at a time: a lock folder with the owner's mark in it. A lock older than a minute is
   * taken over: it is moved aside under a name made of what it was (inode and time). A second run
   * that saw the same old lock gets the same name, and a folder cannot be moved over one with a
   * file in it, so it cannot move the fresh lock of the first run away. The file is put in before
   * the move: a lock of a hook before 0.6.0 is an empty folder, and an empty one can be moved over.
   */
  lock(): boolean {
    if (this.make()) return true;
    const dir = this.path("lock");
    try {
      const s = statSync(dir);
      if (!s.isDirectory()) {
        // No lock of any run. Not a folder that another run has made meanwhile: that one stays.
        unlinkSync(dir);
        return this.make();
      }
      // A lock from the future is old too: the clock went back, and it may be long until it catches up.
      if (Math.abs(Date.now() - s.mtimeMs) <= LOCK_STALE_MS) return false;
      putRight(dir, "folder");
      this.takeAside(`${s.ino}-${Math.round(s.mtimeMs)}`);
    } catch {
      // Released or taken over in the meantime.
      return false;
    }
    return this.make();
  }

  /** Moves the lock seen as old aside; throws when another run has done it already. */
  protected takeAside(seen: string): void {
    writeFileSync(this.path("lock", `taken-${seen}`), "", { mode: 0o600 });
    renameSync(this.path("lock"), this.path(`lock.old-${seen}`));
  }

  private make(): boolean {
    const token = randomBytes(16).toString("hex");
    try {
      mkdirSync(this.path("lock"), { mode: 0o700 });
      // "wx": of two runs that got here with one folder (one slept in between), one is refused.
      writeFileSync(this.path("lock", "owner"), token, { flag: "wx", mode: 0o600 });
    } catch {
      return false;
    }
    this.token = token;
    return true;
  }

  /** The lock is still this run's: not taken over while the computer slept. */
  owns(): boolean {
    if (this.token === null) return false;
    try {
      return readFileSync(this.path("lock", "owner"), "utf8") === this.token;
    } catch {
      return false;
    }
  }

  /** Before every write of a run: one that has lost its lock writes nothing more. */
  private guard(): void {
    if (this.token !== null && !this.owns()) throw new HookError("lock_lost");
  }

  touchLock(): void {
    this.guard();
    try {
      const now = new Date();
      utimesSync(this.path("lock"), now, now);
    } catch {
      // The lock is gone: the next write finds out.
    }
  }

  /** Removes this run's own lock, never another's. */
  unlock(): void {
    const own = this.owns();
    this.token = null;
    if (own) rmSync(this.path("lock"), { recursive: true, force: true });
  }

  /** What runs that died have left: half-written files, locks taken over. */
  sweep(): void {
    this.guard();
    const older = (p: string, ms: number) => {
      try {
        return Date.now() - statSync(p).mtimeMs > ms;
      } catch {
        return false;
      }
    };
    for (const dir of ["spool", "state", "inbox"]) {
      for (const f of list(this.path(dir))) {
        if (f.endsWith(".tmp") && older(this.path(dir, f), TMP_KEEP_MS)) this.remove(dir, f);
      }
    }
    for (const f of list(this.home)) {
      if (f.startsWith("lock.old-") && older(this.path(f), TAKEN_KEEP_MS)) this.remove(f);
    }
  }

  /**
   * T-301: what is forgotten by its age is not forgotten because the clock ran away. Ages are counted
   * at a time the clock showed at least a day ago and has gone on from since: after a jump forward the
   * runs of the first day still count by the clock before it. What is dropped goes a day or two later.
   */
  confirmClock(now: number): void {
    const saved = this.readState("clock.json");
    const at = (k: string) => (isObject(saved) && typeof saved[k] === "number" ? (saved[k] as number) : null);
    let [ref, next] = [at("ref"), at("next")];
    if (next === null || now < next) next = now;
    else if (now - next >= CLOCK_STEADY_MS) [ref, next] = [next, now];
    this.steady = ref ?? Number.NEGATIVE_INFINITY;
    if (ref === at("ref") && next === at("next")) return;
    this.guard();
    this.writeState("clock.json", { ref, next });
  }

  /** The time to count ages at: never later than `now`. */
  ages(now: number): number {
    return Math.min(now, this.steady ?? now);
  }

  // --- inbox/: one file per run, written before the lock is tried

  /**
   * The number in the name says in what order the requests came: the time, but always more than every
   * request before it, also when the clock was put back (T-301). `kind` "open": a session was opened.
   * Under a name of its own, which a hook before 0.7.0 passes over; it would take the request for a
   * damaged one and drop it.
   */
  putRequest(request: unknown, kind: "" | "open" = "", now = Date.now()): void {
    writeJsonAtomic(this.path("inbox", `${this.nextNumber(now)}-${randomBytes(6).toString("hex")}${kind && `.${kind}`}.json`), request);
  }

  private nextNumber(now: number): number {
    // inbox/ first: a request leaves it only after its number is in state/sessions.json.
    const waiting = this.requestNames().map(requestNumber);
    const counted = [...this.readSessions().values()].map((s) => s.n);
    return [...waiting, ...counted].reduce((max, n) => (n < MAX_NUMBER ? Math.max(max, n + 1) : max), now);
  }

  /** Names of the waiting requests, the oldest first. */
  requestNames(): string[] {
    return list(this.path("inbox"))
      .filter((f) => /^\d{1,16}-[0-9a-f]{12}(?:\.open)?\.json$/.test(f))
      .sort((a, b) => requestNumber(a) - requestNumber(b) || (a < b ? -1 : 1));
  }

  readRequest(name: string): unknown {
    return readJson(this.path("inbox", basename(name)));
  }

  /** False when it cannot be removed. */
  dropRequest(name: string): boolean {
    this.guard();
    try {
      // Whatever has the name of a request goes, a folder too: left there, it would stop every run.
      rmSync(this.path("inbox", basename(name)), { recursive: true, force: true });
      return true;
    } catch (err) {
      this.logError("request_stuck", err instanceof Error && "code" in err ? String(err.code) : "-");
      return false;
    }
  }

  /** The logs this computer knows. An entry that is not one is left out; `bad` hears how many. */
  readLogs(bad?: (count: number) => void): Record<string, LogState> {
    const data = this.readState("logs.json");
    const logs: Record<string, LogState> = {};
    let count = isObject(data) || data === undefined ? 0 : 1;
    for (const [path, entry] of Object.entries(isObject(data) ? data : {})) {
      const log = parseLogState(path, entry);
      if (log) logs[path] = log;
      else count += 1;
    }
    if (count > 0) bad?.(count);
    return logs;
  }

  writeLogs(logs: Record<string, LogState>): void {
    const now = this.ages(Date.now());
    const kept: Record<string, LogState> = {};
    for (const [path, log] of Object.entries(logs)) {
      if (now - Date.parse(log.updatedAt) < LOG_KEEP_MS) kept[path] = log;
    }
    this.guard();
    this.writeState("logs.json", kept);
  }

  /** Which key each session has, as its events told. An entry that is not one is left out; `bad` hears how many. */
  readSessions(bad?: (count: number) => void): Map<string, SessionKey> {
    const data = this.readState("sessions.json");
    const sessions = new Map<string, SessionKey>();
    let count = isObject(data) || data === undefined ? 0 : 1;
    for (const [id, entry] of Object.entries(isObject(data) ? data : {})) {
      const session = UUID.test(id) ? parseSessionKey(entry) : null;
      if (session) sessions.set(id, session);
      else count += 1;
    }
    if (count > 0) bad?.(count);
    return sessions;
  }

  /** The sessions told of last are kept. */
  writeSessions(sessions: Map<string, SessionKey>): void {
    this.guard();
    this.writeState("sessions.json", Object.fromEntries([...sessions].sort(([, a], [, b]) => a.n - b.n).slice(-MAX_SESSIONS)));
  }

  /**
   * The queues of every key the plugin has had on this computer, these with them. When the list is
   * damaged there may have been one more, and nobody can say which.
   */
  seeKeys(met: Iterable<string>): Set<string> {
    const saved = this.readState("keys.json");
    const known = Array.isArray(saved) ? saved.filter((k): k is string => typeof k === "string" && KEY_VAR.test(k)) : [];
    const gone = this.removed.has("state/keys.json");
    const damaged = gone || (saved !== undefined && !(Array.isArray(saved) && known.length === saved.length));
    if (damaged && !gone) this.logError("keys_state_invalid", "-");
    const keys = new Set([...known, ...met, ...(damaged ? [UNKNOWN_KEY] : [])]);
    if (damaged || keys.size > known.length) {
      this.guard();
      // Not kept, it may not be known tomorrow that there was another key.
      if (!this.writeState("keys.json", [...keys])) keys.add(UNKNOWN_KEY);
    }
    return keys;
  }

  /** False when the rows are not on the disk. */
  appendSpool(project: string, items: Item[]): boolean {
    if (items.length === 0) return true;
    this.guard();
    const file = ["spool", `${project}.jsonl`];
    return this.attempt(file, "file", () => appendFileSync(this.path(...file), lines(items), { mode: 0o600 }));
  }

  /** The queue of a project, one item per key (the latest wins). */
  readSpool(project: string): Queued[] {
    return items(this.readOwn("spool", `${project}.jsonl`));
  }

  writeSpool(project: string, rows: Queued[]): void {
    this.guard();
    const file = ["spool", `${project}.jsonl`];
    this.attempt(file, "file", () => {
      if (rows.length === 0) rmSync(this.path(...file), { force: true });
      else writeFileAtomic(this.path(...file), rows.map((i) => JSON.stringify(i)).join("\n") + "\n");
    });
  }

  private pendingFile(keyVar: string, sessionId: string): string[] | null {
    // Both parts become a file name only in their known shapes.
    return KEY_VAR.test(keyVar) && UUID.test(sessionId) ? ["pending", keyVar, `${sessionId}.jsonl`] : null;
  }

  /** False when the rows are not on the disk. */
  appendPending(keyVar: string, sessionId: string, items: Item[]): boolean {
    const file = this.pendingFile(keyVar, sessionId);
    if (!file || items.length === 0) return true;
    this.guard();
    this.makeFolder("pending", keyVar);
    return this.attempt(file, "file", () => appendFileSync(this.path(...file), lines(items), { mode: 0o600 }));
  }

  readPending(keyVar: string, sessionId: string): Item[] {
    const file = this.pendingFile(keyVar, sessionId);
    return file ? items(this.readOwn(...file)) : [];
  }

  dropPending(keyVar: string, sessionId: string): void {
    const file = this.pendingFile(keyVar, sessionId);
    if (!file) return;
    this.guard();
    this.remove(...file);
  }

  /**
   * Under the plugin: rows of sessions that never called a FoxCrew tool, and the queues of an
   * earlier key (never sent with another one), are forgotten after 7 days.
   */
  prunePlugin(keyVar: string): void {
    this.guard();
    const now = this.ages(Date.now());
    const old = (p: string) => {
      try {
        return now - statSync(p).mtimeMs > LOG_KEEP_MS;
      } catch {
        return false;
      }
    };
    for (const dir of list(this.path("pending"))) {
      const d = this.path("pending", dir);
      for (const f of list(d)) if (old(join(d, f))) this.remove("pending", dir, f);
      if (dir !== keyVar && list(d).length === 0) this.remove("pending", dir);
    }
    for (const f of list(this.path("spool"))) {
      if (f.startsWith(PLUGIN_PREFIX) && f !== `${keyVar}.jsonl` && old(this.path("spool", f))) this.remove("spool", f);
    }
  }

  /** After a 401 the project is not retried until its address or key changes. */
  blockedFingerprint(project: string): string | null {
    const data = this.readState(`blocked-${project}.json`);
    return data && typeof data === "object" && "fingerprint" in data ? String((data as { fingerprint: unknown }).fingerprint) : null;
  }

  setBlocked(project: string, fingerprint: string): void {
    this.writeState(`blocked-${project}.json`, { fingerprint, at: new Date().toISOString() });
  }

  clearBlocked(project: string): void {
    this.remove("state", `blocked-${project}.json`);
  }

  /** Error code and place only, never the content of a log. */
  logError(code: string, where: string): void {
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const log = this.path("hook.log");
      putRight(log, "file");
      if (size(log) >= HOOK_LOG_MAX_BYTES) renameSync(log, `${log}.1`);
      appendFileSync(log, `${new Date().toISOString()} ${code} ${where}\n`, { mode: 0o600 });
    } catch {
      // Nowhere to write: stay silent.
    }
  }
}

/** Its place in the order the requests came in. */
export function requestNumber(name: string): number {
  return Number(name.slice(0, name.indexOf("-")));
}

/** Rows as they are appended. The empty line first ends a row that a run died in the middle of. */
function lines(items: Item[]): string {
  return "\n" + items.map((i) => JSON.stringify(i)).join("\n") + "\n";
}

/** Items of a JSONL file, one per key (the latest wins); a damaged line is dropped. */
function items(raw: Buffer | null): Queued[] {
  if (raw === null) return [];
  // Line by line from the bytes: a long queue may not fit into one string.
  const byKey = new Map<string, Queued>();
  for (let from = 0; from < raw.length; ) {
    const end = raw.indexOf(0x0a, from);
    const to = end < 0 ? raw.length : end;
    const line = raw.toString("utf8", from, to);
    from = to + 1;
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line) as Queued;
      if (item && typeof item.key === "string") {
        byKey.delete(item.key);
        byKey.set(item.key, item);
      }
    } catch {
      // A damaged line is dropped.
    }
  }
  return [...byKey.values()];
}

/**
 * One of the hook's own files or folders: something else in its place goes, with what is in it, and
 * the rights of its owner come back. Null when there was nothing to put right, or it cannot be.
 */
function putRight(path: string, kind: "file" | "folder"): "removed" | "rights" | null {
  try {
    const s = statSync(path);
    if (kind === "file" ? !s.isFile() : !s.isDirectory()) {
      rmSync(path, { recursive: true, force: true });
      return "removed";
    }
    const rights = kind === "file" ? 0o600 : 0o700;
    if ((s.mode & rights) === rights) return null;
    chmodSync(path, rights);
    return "rights";
  } catch {
    return null;
  }
}

function size(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  writeFileAtomic(path, JSON.stringify(data));
}

function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}
