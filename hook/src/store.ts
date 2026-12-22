// Files the hook keeps in ~/.foxcrew: read offsets of the logs it knows, the queue of items
// waiting to be sent (one per project folder), the lock, the 401 marks and the error log, and
// inbox/: what each run was started for, until a run that holds the lock has done it (T-280).
// Under the plugin (T-091) also pending/<queue>/: rows of sessions that have not called a FoxCrew
// tool yet, one file per session, never sent unless the session does, forgotten after 7 days.

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Item } from "./batch.ts";
import { HookError } from "./config.ts";
import type { LogState } from "./transcript.ts";
import { KEY_VAR, PLUGIN_PREFIX, UUID } from "./values.ts";

const LOCK_STALE_MS = 60_000;
const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A lock taken over stays aside this long: while it is there, nobody can take it over again. */
const TAKEN_KEEP_MS = 24 * 60 * 60 * 1000;
/** A half-written file of a run that died is removed after this. */
const TMP_KEEP_MS = 60 * 60 * 1000;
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

  constructor(home: string) {
    this.home = home;
  }

  private path(...parts: string[]): string {
    return join(this.home, ...parts);
  }

  ensure(): void {
    mkdirSync(this.path("spool"), { recursive: true, mode: 0o700 });
    mkdirSync(this.path("state"), { recursive: true, mode: 0o700 });
    mkdirSync(this.path("pending"), { recursive: true, mode: 0o700 });
    mkdirSync(this.path("inbox"), { recursive: true, mode: 0o700 });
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
      if (Date.now() - s.mtimeMs <= LOCK_STALE_MS) return false;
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
        if (f.endsWith(".tmp") && older(this.path(dir, f), TMP_KEEP_MS)) rmSync(this.path(dir, f), { force: true });
      }
    }
    for (const f of list(this.home)) {
      if (f.startsWith("lock.old-") && older(this.path(f), TAKEN_KEEP_MS)) rmSync(this.path(f), { recursive: true, force: true });
    }
  }

  // --- inbox/: one file per run, written before the lock is tried

  putRequest(request: unknown): void {
    writeJsonAtomic(this.path("inbox", `${Date.now()}-${randomBytes(6).toString("hex")}.json`), request);
  }

  /** Names of the waiting requests, the oldest first. */
  requestNames(): string[] {
    return list(this.path("inbox"))
      .filter((f) => /^\d{1,16}-[0-9a-f]{12}\.json$/.test(f))
      .sort((a, b) => Number(a.split("-")[0]) - Number(b.split("-")[0]) || (a < b ? -1 : 1));
  }

  readRequest(name: string): unknown {
    return readJson(this.path("inbox", basename(name)));
  }

  dropRequest(name: string): void {
    this.guard();
    rmSync(this.path("inbox", basename(name)), { force: true });
  }

  readLogs(): Record<string, LogState> {
    const data = readJson(this.path("state", "logs.json"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, LogState>) : {};
  }

  writeLogs(logs: Record<string, LogState>): void {
    const now = Date.now();
    const kept: Record<string, LogState> = {};
    for (const [path, log] of Object.entries(logs)) {
      if (now - Date.parse(log.updatedAt) < LOG_KEEP_MS) kept[path] = log;
    }
    this.guard();
    writeJsonAtomic(this.path("state", "logs.json"), kept);
  }

  private spoolPath(project: string): string {
    return this.path("spool", `${project}.jsonl`);
  }

  appendSpool(project: string, items: Item[]): void {
    if (items.length === 0) return;
    this.guard();
    appendFileSync(this.spoolPath(project), lines(items), { mode: 0o600 });
  }

  /** The queue of a project, one item per key (the latest wins). */
  readSpool(project: string): Queued[] {
    return readItems(this.spoolPath(project));
  }

  writeSpool(project: string, items: Queued[]): void {
    this.guard();
    if (items.length === 0) {
      rmSync(this.spoolPath(project), { force: true });
      return;
    }
    writeFileAtomic(this.spoolPath(project), items.map((i) => JSON.stringify(i)).join("\n") + "\n");
  }

  private pendingPath(keyVar: string, sessionId: string): string | null {
    // Both parts become a file name only in their known shapes.
    return KEY_VAR.test(keyVar) && UUID.test(sessionId) ? this.path("pending", keyVar, `${sessionId}.jsonl`) : null;
  }

  appendPending(keyVar: string, sessionId: string, items: Item[]): void {
    const p = this.pendingPath(keyVar, sessionId);
    if (!p || items.length === 0) return;
    this.guard();
    mkdirSync(join(p, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(p, lines(items), { mode: 0o600 });
  }

  readPending(keyVar: string, sessionId: string): Item[] {
    const p = this.pendingPath(keyVar, sessionId);
    return p ? readItems(p) : [];
  }

  dropPending(keyVar: string, sessionId: string): void {
    const p = this.pendingPath(keyVar, sessionId);
    if (!p) return;
    this.guard();
    rmSync(p, { force: true });
  }

  /**
   * Under the plugin: rows of sessions that never called a FoxCrew tool, and the queues of an
   * earlier key (never sent with another one), are forgotten after 7 days.
   */
  prunePlugin(keyVar: string): void {
    this.guard();
    const now = Date.now();
    const old = (p: string) => {
      try {
        return now - statSync(p).mtimeMs > LOG_KEEP_MS;
      } catch {
        return false;
      }
    };
    for (const dir of list(this.path("pending"))) {
      const d = this.path("pending", dir);
      for (const f of list(d)) if (old(join(d, f))) rmSync(join(d, f), { force: true });
      if (dir !== keyVar && list(d).length === 0) rmSync(d, { recursive: true, force: true });
    }
    for (const f of list(this.path("spool"))) {
      if (f.startsWith(PLUGIN_PREFIX) && f !== `${keyVar}.jsonl` && old(this.path("spool", f))) rmSync(this.path("spool", f), { force: true });
    }
  }

  /** After a 401 the project is not retried until its address or key changes. */
  blockedFingerprint(project: string): string | null {
    const data = readJson(this.path("state", `blocked-${project}.json`));
    return data && typeof data === "object" && "fingerprint" in data ? String((data as { fingerprint: unknown }).fingerprint) : null;
  }

  setBlocked(project: string, fingerprint: string): void {
    writeJsonAtomic(this.path("state", `blocked-${project}.json`), { fingerprint, at: new Date().toISOString() });
  }

  clearBlocked(project: string): void {
    rmSync(this.path("state", `blocked-${project}.json`), { force: true });
  }

  /** Error code and place only, never the content of a log. */
  logError(code: string, where: string): void {
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const log = this.path("hook.log");
      if (size(log) >= HOOK_LOG_MAX_BYTES) renameSync(log, `${log}.1`);
      appendFileSync(log, `${new Date().toISOString()} ${code} ${where}\n`, { mode: 0o600 });
    } catch {
      // Nowhere to write: stay silent.
    }
  }
}

/** Rows as they are appended. The empty line first ends a row that a run died in the middle of. */
function lines(items: Item[]): string {
  return "\n" + items.map((i) => JSON.stringify(i)).join("\n") + "\n";
}

/** Items of a JSONL file, one per key (the latest wins); a damaged line is dropped. */
function readItems(path: string): Queued[] {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    return [];
  }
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
