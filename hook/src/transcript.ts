// Reads a Claude Code session log (JSONL) from a saved byte offset and turns it into
// numbers. The log format is internal to Claude Code and changes between versions, so
// unknown records are skipped and a model record without usage is counted as a parse miss.
// Nothing but ids, names, timestamps and counts is taken from a record.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { usageKey, type Item, type UsageItem } from "./batch.ts";
import { HookError, isObject } from "./config.ts";
import { agentId, agentType, callsFoxCrew, effort, isoTime, KEY_VAR, logPath, model, origin, requestId as reqId, semver, sessionName, uuid } from "./values.ts";

export type TurnState = {
  promptId: string;
  startedAt: string;
  origin: string | null;
  requestIds: string[];
  /** Where in the log it begins; missing in states written before 0.7.0 (T-301). */
  place?: number;
  last?: LastStart;
};

/**
 * The last of the records that begin a turn, when there are several: a message sent while the turn went
 * on, or, in a fork made by an older Claude Code, the copied turns. They have the number of the fork's
 * first own turn there, and nothing else says that they are copies (T-301).
 */
export type LastStart = {
  place: number;
  startedAt: string;
  origin: string | null;
  /** The requests of the turn before it. */
  requests: number;
};

/** A turn that is over: a run may be asked for it after the next one has begun (T-280). */
export type PastTurn = { promptId: string; startedAt: string; origin: string | null; requests: number; place?: number; last?: LastStart };

/** How many of them a log remembers. */
export const PAST_TURNS = 20;

export type LogState = {
  path: string;
  /** keyVar of the project the log belongs to. */
  project: string;
  sessionId: string;
  agentId: string | null;
  agentType: string | null;
  /** Where the next read starts: the end of the last whole line read. A request whose later
   *  records arrive after that is sent again with the same key and its final usage. */
  offset: number;
  sessionName: string | null;
  ccVersion: string | null;
  turn: TurnState | null;
  /** The turns before `turn`, the latest last; missing in states written before 0.6.0. */
  past?: PastTurn[];
  /** Where this version stopped reading, and the turn it was in. A hook before 0.6.0, still run by a
   *  session opened before the update, moves `offset` on and forgets the turns it passes; it leaves
   *  this as it is, so the part it read is read again (T-280). */
  own?: { offset: number; turn: TurnState | null };
  updatedAt: string;
  /** The log has called a FoxCrew tool at least once. Under the plugin only such sessions are
   *  sent (T-091); missing in states written before. */
  foxcrew?: boolean;
  /** A record was seen that says of itself that it is copied, as a Claude Code that does so writes it into
   *  every copy: what does not say it is the log's own. */
  marked?: boolean;
  /** Which file was read: another one under the same path is read from its top (T-301). */
  ino?: number;
  /** A session's own log: the session it was branched from, null when it is no branch (T-333). Missing: it has
   *  no request yet that would tell, or a hook before 0.8.0 read it last. */
  forkedFrom?: string | null;
};

/** An entry of state/logs.json, checked: null when it is not one, and the log is then read from its top. */
export function parseLogState(path: string, data: unknown): LogState | null {
  if (!isObject(data) || typeof data.project !== "string" || !KEY_VAR.test(data.project)) return null;
  const sessionId = uuid(data.sessionId);
  const updatedAt = isoTime(data.updatedAt);
  const turn = parseTurn(data.turn);
  if (!logPath(path) || !sessionId || !updatedAt || !isOffset(data.offset) || turn === undefined) return null;
  const own = isObject(data.own) ? { offset: data.own.offset, turn: parseTurn(data.own.turn) } : null;
  const past = Array.isArray(data.past) ? data.past.filter(isPastTurn) : null;
  return {
    path,
    project: data.project,
    sessionId,
    agentId: agentId(data.agentId),
    agentType: agentType(data.agentType),
    offset: data.offset,
    sessionName: sessionName(data.sessionName),
    ccVersion: semver(data.ccVersion),
    turn,
    ...(past ? { past } : {}),
    ...(own && isOffset(own.offset) && own.turn !== undefined ? { own: { offset: own.offset, turn: own.turn } } : {}),
    updatedAt,
    ...(data.foxcrew === true ? { foxcrew: true } : {}),
    ...(data.marked === true ? { marked: true } : {}),
    ...(typeof data.ino === "number" ? { ino: data.ino } : {}),
    ...(data.forkedFrom === null || uuid(data.forkedFrom) ? { forkedFrom: uuid(data.forkedFrom) } : {}),
  };
}

const isOffset = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Undefined when it is neither a turn nor null. */
function parseTurn(v: unknown): TurnState | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const promptId = uuid(v.promptId);
  const startedAt = isoTime(v.startedAt);
  if (!promptId || !startedAt || !Array.isArray(v.requestIds)) return undefined;
  return { promptId, startedAt, origin: origin(v.origin), requestIds: v.requestIds.filter((r): r is string => reqId(r) !== null), ...(isOffset(v.place) ? { place: v.place } : {}), ...(isLastStart(v.last) ? { last: v.last } : {}) };
}

function isLastStart(v: unknown): v is LastStart {
  return isObject(v) && isOffset(v.place) && isoTime(v.startedAt) !== null && (v.origin === null || origin(v.origin) !== null) && isOffset(v.requests);
}

function isPastTurn(v: unknown): v is PastTurn {
  return isObject(v) && uuid(v.promptId) !== null && isoTime(v.startedAt) !== null && (v.origin === null || origin(v.origin) !== null) && isOffset(v.requests) && (v.place === undefined || isOffset(v.place)) && (v.last === undefined || isLastStart(v.last));
}

/** Requests of another session, copied into this log when it was forked from that one. */
export type Copied = {
  sessionId: string;
  usage: UsageItem[];
  /** A FoxCrew tool was called in the conversation by then. */
  foxcrew: boolean;
};

export type ReadResult = {
  state: LogState;
  /** The session's own requests. */
  usage: UsageItem[];
  copied: Copied[];
  misses: number;
  /** Where the read began: with the session, what makes the key of its misses. */
  start: number;
  /** Where in the log each row's request begins, by the row's key. */
  places: Map<string, number>;
  /** The file as it was found; null: it was not. */
  file: { size: number; ino: number } | null;
};

const MAX_READ = 64 * 1024 * 1024;
const PIECE = 1024 * 1024;

// A fork's log begins with the conversation it was forked from. Claude Code says so in the copy (since
// 2.1.327): a request names the session that made it, a turn has in turnPromptId the number it had. An
// older one says it after /branch only, in forkedFrom, which names the log the record was taken from; after
// --fork-session it says nothing.

/**
 * The session that made this request, when it is not the log's own. `/branch` copies the logs of the
 * subagents as they are: there the records themselves name the session they are of.
 */
function copyOf(record: Record<string, unknown>, log: LogState): string | null {
  const session = uuid(record.requestSessionId) ?? uuid(isObject(record.forkedFrom) ? record.forkedFrom.sessionId : null) ?? (log.agentId ? uuid(record.sessionId) : null);
  return session === log.sessionId ? null : session;
}

/**
 * Where the session of a log is from, after one more request of the log: the last one copied into it names the
 * nearest session that made a request itself. The first one that is no copy says that there are no more.
 */
const sourceAfter = (was: string | null | undefined, copiedFrom: string | null): string | null => copiedFrom ?? was ?? null;

/** The same of the part that was read before, by a hook that did not keep it. Undefined: there is no request in it. */
function sourceBefore(log: LogState): string | null | undefined {
  let source: string | undefined;
  for (const line of linesOf(log.path, log.offset)) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(record) || !isRequest(record)) continue;
    const from = copyOf(record, log);
    if (!from) return sourceAfter(source, null);
    source = from;
  }
  return source;
}

/** A model request. What Claude Code writes in the place of one that failed is none. */
const isRequest = (record: Record<string, unknown>): boolean =>
  record.type === "assistant" && reqId(record.requestId) !== null && isObject(record.message) && record.message.model !== "<synthetic>";

/** The whole lines at the top of a file, read piece by piece: most often the first few are enough. */
function* linesOf(path: string, end: number): Generator<string> {
  const fd = openSync(path, "r");
  try {
    let rest = Buffer.alloc(0);
    for (let at = 0; at < end; ) {
      const piece = Buffer.alloc(Math.min(PIECE, end - at));
      const got = readSync(fd, piece, 0, piece.length, at);
      if (got === 0) return;
      at += got;
      rest = Buffer.concat([rest, piece.subarray(0, got)]);
      let start = 0;
      for (let to = rest.indexOf(0x0a); to >= 0; to = rest.indexOf(0x0a, start)) {
        yield rest.toString("utf8", start, to);
        start = to + 1;
      }
      rest = rest.subarray(start);
    }
  } finally {
    closeSync(fd);
  }
}

const isCopiedTurn = (record: Record<string, unknown>): boolean =>
  record.forkedFrom !== undefined || (record.turnPromptId !== undefined && record.turnPromptId !== record.promptId);

/** The oldest Claude Code seen to write attributionAgent into every request of a subagent. */
const ATTRIBUTED_SINCE = [2, 1, 300];

/** The oldest one seen to write into every request it copies whose it is. */
const MARKED_SINCE = [2, 1, 327];

const isAttributed = (version: unknown) => isSince(ATTRIBUTED_SINCE, version);

function isSince(oldest: number[], version: unknown): boolean {
  const v = semver(version)?.split("-")[0]?.split(".").map(Number);
  const i = oldest.findIndex((n, at) => v?.[at] !== n);
  return i < 0 || (v?.[i] ?? 0) > (oldest[i] ?? 0);
}

export function readNew(from: LogState): ReadResult {
  // Read again after an older hook: the same keys, so nothing counts twice.
  let log: LogState = from.own && from.own.offset !== from.offset ? { ...from, ...from.own } : from;
  let [size, ino] = [0, 0];
  const nothing = (file: ReadResult["file"]): ReadResult => ({ state: file ? { ...log, ino: file.ino } : log, usage: [], copied: [], misses: 0, start: log.offset, places: new Map(), file });
  try {
    const s = statSync(log.path);
    // A folder, a pipe or a device under the name of a log: a read of a pipe might never end.
    if (!s.isFile()) throw new HookError("not_a_file");
    [size, ino] = [s.size, s.ino];
  } catch (err) {
    if (err instanceof HookError) throw err;
    return nothing(null);
  }
  const file = { size, ino };
  // A log that shrank, or is another file now, was replaced: start again from the top (keys keep it
  // from counting twice).
  if (size < log.offset || (log.ino !== undefined && log.ino !== ino)) log = fromTop(log);
  // Once for a log: what is read from here on is looked at below.
  if (log.agentId === null && log.forkedFrom === undefined && log.offset > 0) log = { ...log, forkedFrom: sourceBefore(log) };
  const start = log.offset;
  if (size === start) return nothing(file);

  const length = Math.min(size - start, MAX_READ);
  const buf = Buffer.alloc(length);
  const fd = openSync(log.path, "r");
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }

  // Only whole lines: a line still being written is read next time.
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < 0) return nothing(file);

  const state: LogState = { ...log, ino, turn: log.turn ? { ...log.turn, requestIds: [...log.turn.requestIds] } : null };
  const requests = new Map<string, { record: Record<string, unknown>; promptId: string | null; place: number }>();
  const copies = new Map<string, { sessionId: string; requests: Map<string, { record: Record<string, unknown>; promptId: string | null }>; sessionName: string | null; foxcrew: boolean }>();
  let copiedPrompt: string | null = null;
  let misses = 0;
  let lineStart = 0;

  while (lineStart <= lastNewline) {
    const lineEnd = buf.indexOf(0x0a, lineStart);
    const place = start + lineStart;
    const text = buf.subarray(lineStart, lineEnd).toString("utf8").trim();
    lineStart = lineEnd + 1;
    if (!text) continue;

    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch {
      misses += 1;
      continue;
    }
    if (!isObject(record)) {
      misses += 1;
      continue;
    }

    if (record.version !== undefined) {
      const v = semver(record.version);
      if (v) state.ccVersion = v;
      else misses += 1;
    }

    switch (record.type) {
      case "assistant": {
        const requestId = reqId(record.requestId);
        const message = isObject(record.message) ? record.message : null;
        // Of a copy too: the fork goes on with a conversation that works with FoxCrew.
        if (message && callsFoxCrew(message.content)) state.foxcrew = true;
        const from = copyOf(record, log);
        if (!requestId || !message) {
          misses += from ? 0 : 1;
          break;
        }
        if (message.model === "<synthetic>") break;
        if (log.agentId === null) state.forkedFrom = sourceAfter(state.forkedFrom, from);
        if (!isObject(message.usage) || !model(message.model) || !isoTime(record.timestamp)) {
          misses += from ? 0 : 1;
          break;
        }
        if (from) {
          // forkedFrom alone may come from a /branch before: a fork of that log by an older Claude Code says
          // nothing of the rest it copied.
          if (record.requestSessionId !== undefined) state.marked = true;
          // So the turn it is of, begun by a record that does not say it is a copy, is one too. Such a record
          // has the number of the fork's own turn, not the one the request was made under.
          if (state.turn?.requestIds.length === 0) {
            copiedPrompt = null;
            state.turn = null;
          }
          const copy = copies.get(from) ?? { sessionId: from, requests: new Map(), sessionName: null, foxcrew: false };
          copy.requests.set(requestId, { record, promptId: copy.requests.get(requestId)?.promptId ?? copiedPrompt });
          // As they were by its last request: what comes after it is the fork's.
          copies.set(from, { ...copy, sessionName: state.sessionName, foxcrew: state.foxcrew === true });
          break;
        }
        const seen = requests.get(requestId);
        // The last record of a request carries its final usage.
        requests.set(requestId, { record, promptId: seen ? seen.promptId : (state.turn?.promptId ?? null), place: seen ? seen.place : place });
        if (state.turn && !state.turn.requestIds.includes(requestId)) state.turn.requestIds.push(requestId);
        break;
      }
      case "user": {
        const startsTurn = typeof record.promptSource === "string" || typeof record.turnOrigin === "string";
        if (!startsTurn || record.promptId === undefined) break;
        // It began and ended in another session; it is no turn of this one.
        if (isCopiedTurn(record)) {
          if (record.turnPromptId !== undefined) state.marked = true;
          copiedPrompt = uuid(record.turnPromptId) ?? uuid(record.promptId);
          break;
        }
        const promptId = uuid(record.promptId);
        const startedAt = isoTime(record.timestamp);
        if (!promptId || !startedAt) {
          misses += 1;
          break;
        }
        // An older Claude Code writes this log: the marks before came with what it copied, and it adds none.
        if (semver(record.version) && !isSince(MARKED_SINCE, record.version)) state.marked = false;
        const turnOrigin = record.turnOrigin === undefined ? null : origin(record.turnOrigin);
        if (state.turn?.promptId !== promptId) {
          if (record.turnOrigin !== undefined && !turnOrigin) misses += 1;
          if (state.turn) {
            state.past = [...(state.past ?? []), pastTurn(state.turn)].slice(-PAST_TURNS);
          }
          state.turn = { promptId, startedAt, origin: turnOrigin, requestIds: [], place };
        } else state.turn.last = { place, startedAt, origin: turnOrigin, requests: state.turn.requestIds.length };
        break;
      }
      case "agent-name": {
        // A name that does not fit is dropped; it is not a change of the log format.
        const name = sessionName(record.agentName);
        if (name) state.sessionName = name;
        break;
      }
      case "custom-title": {
        // A name that does not fit is dropped; it is not a change of the log format.
        const name = sessionName(record.customTitle);
        if (name) state.sessionName = name;
        break;
      }
      default:
        // Unknown or uninteresting record: skipped.
        break;
    }
  }

  // The log of a subagent that is a fork begins with a part of its parent's request, which has no
  // attributionAgent. The whole of it is in the parent's log. An older Claude Code never wrote the field.
  if (log.agentType === "fork") {
    for (const [requestId, { record }] of requests) if (record.attributionAgent === undefined && isAttributed(record.version)) requests.delete(requestId);
  }

  const usage: UsageItem[] = [];
  const places = new Map<string, number>();
  for (const [requestId, r] of requests) {
    // The state read so far: the session's name may have come in this very read (T-102).
    const item = toUsage({ ...log, sessionName: state.sessionName }, requestId, r.record, r.promptId);
    if (item) {
      usage.push(item);
      places.set(item.key, r.place);
    } else misses += 1;
  }

  const copied: Copied[] = [...copies.values()].map(({ sessionId, sessionName, foxcrew, requests: of }) => ({
    sessionId,
    usage: [...of].flatMap(([requestId, r]) => toUsage({ ...log, sessionId, sessionName }, requestId, r.record, r.promptId) ?? []),
    foxcrew,
  }));

  state.offset = start + lastNewline + 1;
  state.own = { offset: state.offset, turn: state.turn };
  state.updatedAt = new Date().toISOString();
  return { state, usage, copied, misses, start, places, file };
}

/** The state of a log that was replaced: its turns are known, but not where they are now. */
function fromTop(log: LogState): LogState {
  const turns = [...(log.past ?? []), ...(log.turn ? [pastTurn(log.turn)] : [])];
  return { ...log, forkedFrom: undefined, offset: 0, turn: null, own: { offset: 0, turn: null }, past: turns.slice(-PAST_TURNS).map(({ promptId, startedAt, origin, requests }) => ({ promptId, startedAt, origin, requests })) };
}

export function pastTurn({ requestIds, ...turn }: TurnState): PastTurn {
  return { ...turn, requests: requestIds.length };
}

/** Where every session is from whose own log tells it (T-333). */
export function sourcesOf(logs: Iterable<LogState>): Map<string, string | null> {
  const sources = new Map<string, string | null>();
  for (const { sessionId, forkedFrom } of logs) if (forkedFrom !== undefined && !sources.get(sessionId)) sources.set(sessionId, forkedFrom);
  return sources;
}

/** How Claude Code ends the name it gives a branch when the person gives none. The rest are the first words of the conversation. */
const MADE_UP = / \(Branch(?: \d+)?\)$/;

/** The name that may leave the computer. `source` as above; undefined: it is not known whether the session is a branch. */
export const givenName = (name: string | null, source: string | null | undefined): string | null => (source !== null && name !== null && MADE_UP.test(name) ? null : name);

/** A row as it goes into the queue. Only then is it told what its session is: the name stands in the log before the copies do. */
export function outgoing(item: Item, sources: Map<string, string | null>): Item {
  if (item.kind === "parse_miss") return item;
  const source = sources.get(item.session_id);
  return { ...item, session_name: givenName(item.session_name, source), forked_from: source ?? null };
}

function toUsage(log: LogState, requestId: string, record: Record<string, unknown>, promptId: string | null): UsageItem | null {
  const message = record.message as Record<string, unknown>;
  const u = message.usage as Record<string, unknown>;
  const at = isoTime(record.timestamp);
  const modelId = model(message.model);
  if (!at || !modelId) return null;
  // The session is the one the hook was started for, never what a record says.
  const sessionId = log.sessionId;
  const cacheCreation = isObject(u.cache_creation) ? u.cache_creation : {};
  const details = isObject(u.output_tokens_details) ? u.output_tokens_details : {};
  const server = isObject(u.server_tool_use) ? u.server_tool_use : {};
  return {
    kind: "usage",
    key: usageKey(sessionId, requestId),
    session_id: sessionId,
    agent_id: log.agentId,
    agent_type: log.agentType,
    prompt_id: promptId,
    request_id: requestId,
    at,
    model: modelId,
    effort: effort(record.effort),
    session_name: log.sessionName,
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    thinking_tokens: num(details.thinking_tokens),
    cache_read_tokens: num(u.cache_read_input_tokens),
    cache_write_tokens: num(u.cache_creation_input_tokens),
    cache_write_5m_tokens: num(cacheCreation.ephemeral_5m_input_tokens),
    cache_write_1h_tokens: num(cacheCreation.ephemeral_1h_input_tokens),
    web_search_requests: num(server.web_search_requests),
    web_fetch_requests: num(server.web_fetch_requests),
  };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}
