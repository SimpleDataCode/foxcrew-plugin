// T-301: whose a row is. The key of a computer may change, and two keys may belong to two
// workspaces: a row goes only into the queue of the key its session had when the row was written,
// whoever reads it and when.
//
// The clock does not decide it, because it may be wrong and be put right. What was written before an
// event and what after it is told by the row's place in its log: every request carries the sizes
// the session's logs had at that moment (Marks). Which event came later is told by the numbers of
// the requests (Store.putRequest). The time counts only where there is no size to go by: the request
// of a hook before 0.7.0, a log that was replaced since, a log in a folder of its own.

import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isObject } from "./config.ts";
import { KEY_VAR, logPath } from "./values.ts";

/** How long before an event a row may be written and still be taken for the event's key, in a log nothing is known of. */
const UNKNOWN_LOG_MS = 7 * 24 * 60 * 60 * 1000;

/** The number of a request is the time it is written at; one so far ahead of the clock says that the clock went back. */
const CLOCK_BEHIND_MS = 60 * 1000;

const AGENT_LOG = /^agent-[0-9A-Za-z_-]{1,64}\.jsonl$/;

/** The size of every log of a session at one moment, and which file it was: a replaced one has another number. */
export type Marks = {
  /** The path of the session's own log. */
  log: string;
  files: Record<string, { size: number; ino: number }>;
};

/** Something a session's hook told: with this key it was opened, or a turn or a subagent of it ended. */
export type KeyEvent = {
  keyVar: string;
  /** Its place in the order they came in. */
  n: number;
  /** What the clock said; see above when it counts. */
  at: number;
  marks: Marks | null;
  /** What it was: the session was opened, or a turn of it ended; neither: a subagent did. */
  opened: boolean;
  turned: boolean;
  /** Opened with an empty log. A session that is not may begin with a copy of another one's rows. */
  fresh: boolean;
};

/** What is kept of a session between runs: its key, by the last event that told it, its last opening and whether a turn has ended since. */
export type SessionKey = { keyVar: string; n: number; opened: KeyEvent | null; turned: boolean };

/** The session's key after these events. */
export function keyAfter(was: SessionKey | null, events: KeyEvent[]): SessionKey | null {
  return events.reduce<SessionKey | null>((s, e) => ({ keyVar: e.keyVar, n: e.n, opened: e.opened ? e : (s?.opened ?? null), turned: e.turned || (s?.turned ?? false) }), was);
}

/** A log as it was just read. */
export type ReadLog = {
  path: string;
  ino: number | null;
  size: number;
  agent: boolean;
  /** The key it was known under before this run; null: it was not known. */
  known: string | null;
};

/** `marked`: were it a copy from another session's log, it would say so, as others in the session's logs do. */
export type Row = { place: number; marked: boolean; at: number; prompt: string | null };

/** Where the logs of a session's subagents are: in a folder of the session, or next to its own log. */
const agentFolders = (log: string) => [join(log.slice(0, -".jsonl".length), "subagents"), dirname(log)];

/** Null when the folders cannot be read: then nothing is said about what was there. */
export function marksOf(log: string, own: string = log): Marks | null {
  const files: Marks["files"] = {};
  const add = (path: string) => {
    try {
      const s = statSync(path);
      if (s.isFile()) files[basename(path)] = { size: s.size, ino: s.ino };
    } catch {
      // Not there.
    }
  };
  for (const dir of agentFolders(log)) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) return null;
    }
    for (const name of names) if (AGENT_LOG.test(name)) add(join(dir, name));
  }
  add(log);
  if (own !== log) add(own);
  return { log, files };
}

export function parseMarks(v: unknown): Marks | null {
  if (!isObject(v) || !isObject(v.files)) return null;
  const log = logPath(v.log);
  const files: Marks["files"] = {};
  for (const [name, f] of Object.entries(v.files)) {
    if (!isObject(f) || !isCount(f.size) || !isCount(f.ino)) return null;
    files[name] = { size: f.size, ino: f.ino };
  }
  return log ? { log, files } : null;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** An entry of state/sessions.json, checked; null when it is not one. */
export function parseSessionKey(v: unknown): SessionKey | null {
  if (!isObject(v) || typeof v.keyVar !== "string" || !KEY_VAR.test(v.keyVar) || !isCount(v.n)) return null;
  const turned = v.turned === true;
  if (v.opened === null) return { keyVar: v.keyVar, n: v.n, opened: null, turned };
  const o = v.opened;
  if (!isObject(o) || typeof o.keyVar !== "string" || !KEY_VAR.test(o.keyVar) || !isCount(o.n) || !isCount(o.at)) return null;
  const marks = parseMarks(o.marks);
  if (o.marks !== null && !marks) return null;
  return { keyVar: v.keyVar, n: v.n, opened: { keyVar: o.keyVar, n: o.n, at: o.at, marks, opened: true, turned: false, fresh: o.fresh === true }, turned };
}

/** How long the log was at the event; null: not known, or it is another file now. */
export function sizeAt(e: KeyEvent, log: ReadLog): number | null {
  if (!e.marks) return null;
  const f = e.marks.files[basename(log.path)];
  const own = log.path === e.marks.log || agentFolders(e.marks.log).includes(dirname(log.path));
  // A subagent's log that was not there yet: all of it came later.
  if (!f) return own ? 0 : null;
  return f.size > log.size || (log.ino !== null && f.ino !== log.ino) ? null : f.size;
}

/** The row was written after the event. */
function isAfter(e: KeyEvent, log: ReadLog, row: Row): boolean {
  const size = sizeAt(e, log);
  if (size === null) return row.at >= e.at;
  return row.place >= size;
}

/**
 * The row may be a copy that does not say so (nothing in the session's logs does: an older Claude Code):
 * the session began without a log and not as a new one, so it may be a fork, and the conversation it was
 * forked from comes into its log later. Its rows have their old times, but a clock that was wrong may have
 * given them any. So nothing in the session's own log is taken for its own before a turn of it has ended.
 * Of a subagent's log the time has to do.
 */
export function maybeCopy(e: KeyEvent, log: ReadLog, row: Row): boolean {
  if (row.marked || !e.opened || e.fresh || !e.marks || (e.marks.files[basename(e.marks.log)]?.size ?? 0) > 0) return false;
  return !log.agent || row.at < e.at || e.n - e.at > CLOCK_BEHIND_MS;
}

/** The subagent's log grew between the opening and the end: the end is one of a run after it. */
export function grew(opening: KeyEvent, end: KeyEvent, log: ReadLog): boolean {
  const [from, to] = [sizeAt(opening, log), sizeAt(end, log)];
  return from === null || to === null || to > from;
}

/**
 * Whose the rows of a log are; null: nobody's, and they are not sent. In this order:
 * 1. the key of the event that ended the row's turn (a subagent's row: the run it is of), but not of what
 *    may be a copy under that turn's number;
 * 2. the key of the last event of the session before the row;
 * 3. the key the session, or else its log, was known under before this run;
 * 4. of a session nothing is known of, the key of its first event.
 * What was written before an opening in a log that was not known then, or is a copy, may be of
 * another key. It is nobody's when this computer has had another key (`several`).
 *
 * `events` are those not counted yet, in their order; `ends` are the ends of turns or runs in this log, a
 * turn with the place of the last record that begins it.
 */
export function ownerOf(
  log: ReadLog,
  s: { was: SessionKey | null; events: KeyEvent[]; ends: { e: KeyEvent; prompt: string | null; place: number }[]; several: boolean },
): (row: Row) => string | null {
  const { was, events, ends, several } = s;
  const openings = [...(was?.opened ? [was.opened] : []), ...events.filter((e) => e.opened)];
  const byPrompt = new Map(ends.flatMap(({ e, prompt, place }) => (prompt ? [[prompt, { keyVar: e.keyVar, place }] as const] : [])));
  // Once a turn has ended after the opening, the copy is in the log and has been read.
  const copied = was?.opened && (log.agent || !was.turned) ? was.opened : null;
  const first = [...events, ...ends.map(({ e }) => e)].sort((a, b) => a.n - b.n)[0];
  const unsure = (key: string) => (several ? null : key);

  /**
   * The row is before the last record that begins its turn. In a fork made by an older Claude Code that is the
   * fork's own turn, and what is before it the copy: it gives every copied turn the number of that one and says
   * nothing more. Elsewhere it is a message sent while the turn went on, so it matters only where nothing
   * says that the session was no fork.
   */
  const isCopied = (row: Row, place: number) =>
    row.place < place && !row.marked && (openings.length > 0 ? openings.some((o) => (o.marks ? maybeCopy(o, log, row) : !o.fresh)) : !was && !log.known);

  return (row) => {
    const ended = log.agent || row.prompt === null ? undefined : byPrompt.get(row.prompt);
    const copy = ended !== undefined && isCopied(row, ended.place);
    if (log.agent) {
      const end = ends.find(({ e }) => !isAfter(e, log, row))?.e;
      if (end && !openings.some((o) => o.n < end.n && grew(o, end, log) && (!isAfter(o, log, row) || maybeCopy(o, log, row)))) return end.keyVar;
    } else if (ended && !copy) return ended.keyVar;

    const before = events.findLast((e) => isAfter(e, log, row));
    if (before) return maybeCopy(before, log, row) ? unsure(before.keyVar) : before.keyVar;
    if (was) return (was.opened && !isAfter(was.opened, log, row)) || (copied && maybeCopy(copied, log, row)) ? unsure(was.keyVar) : was.keyVar;
    if (log.known) return log.known;
    if (!first) return null;
    return first.opened || copy || row.at < first.at - UNKNOWN_LOG_MS ? unsure(first.keyVar) : first.keyVar;
  };
}
