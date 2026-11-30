// Files the hook keeps in ~/.foxcrew: read offsets of the logs it knows, the queue of items
// waiting to be sent (one per project folder), the lock, the 401 marks and the error log.
// Under the plugin (T-091) also pending/<queue>/: rows of sessions that have not called a FoxCrew
// tool yet, one file per session, never sent unless the session does, forgotten after 7 days.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Item } from "./batch.ts";
import type { LogState } from "./transcript.ts";
import { KEY_VAR, PLUGIN_PREFIX, UUID } from "./values.ts";

const LOCK_STALE_MS = 60_000;
const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export class Store {
  readonly home: string;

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
  }

  /** One run at a time: a lock folder; a lock older than a minute is taken over. */
  lock(): boolean {
    const dir = this.path("lock");
    try {
      mkdirSync(dir);
      return true;
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > LOCK_STALE_MS) {
          rmSync(dir, { recursive: true, force: true });
          mkdirSync(dir);
          return true;
        }
      } catch {
        // Another run got there first.
      }
      return false;
    }
  }

  touchLock(): void {
    try {
      const now = new Date();
      utimesSync(this.path("lock"), now, now);
    } catch {
      // The lock is gone: nothing to renew.
    }
  }

  unlock(): void {
    rmSync(this.path("lock"), { recursive: true, force: true });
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
    writeJsonAtomic(this.path("state", "logs.json"), kept);
  }

  private spoolPath(project: string): string {
    return this.path("spool", `${project}.jsonl`);
  }

  appendSpool(project: string, items: Item[]): void {
    if (items.length === 0) return;
    appendFileSync(this.spoolPath(project), items.map((i) => JSON.stringify(i)).join("\n") + "\n", { mode: 0o600 });
  }

  /** The queue of a project, one item per key (the latest wins). */
  readSpool(project: string): Item[] {
    return readItems(this.spoolPath(project));
  }

  writeSpool(project: string, items: Item[]): void {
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
    mkdirSync(join(p, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(p, items.map((i) => JSON.stringify(i)).join("\n") + "\n", { mode: 0o600 });
  }

  readPending(keyVar: string, sessionId: string): Item[] {
    const p = this.pendingPath(keyVar, sessionId);
    return p ? readItems(p) : [];
  }

  dropPending(keyVar: string, sessionId: string): void {
    const p = this.pendingPath(keyVar, sessionId);
    if (p) rmSync(p, { force: true });
  }

  /**
   * Under the plugin: rows of sessions that never called a FoxCrew tool, and the queues of an
   * earlier key (never sent with another one), are forgotten after 7 days.
   */
  prunePlugin(keyVar: string): void {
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
      appendFileSync(this.path("hook.log"), `${new Date().toISOString()} ${code} ${where}\n`, { mode: 0o600 });
    } catch {
      // Nowhere to write: stay silent.
    }
  }
}

/** Items of a JSONL file, one per key (the latest wins); a damaged line is dropped. */
function readItems(path: string): Item[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const byKey = new Map<string, Item>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line) as Item;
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
