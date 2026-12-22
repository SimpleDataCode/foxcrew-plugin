// Reads a Claude Code session log (JSONL) from a saved byte offset and turns it into
// numbers. The log format is internal to Claude Code and changes between versions, so
// unknown records are skipped and a model record without usage is counted as a parse miss.
// Nothing but ids, names, timestamps and counts is taken from a record.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { usageKey, type UsageItem } from "./batch.ts";
import { isObject } from "./config.ts";
import { callsFoxCrew, effort, isoTime, model, origin, requestId as reqId, semver, sessionName, uuid } from "./values.ts";

export type TurnState = {
  promptId: string;
  startedAt: string;
  origin: string | null;
  requestIds: string[];
};

/** A turn that is over: a run may be asked for it after the next one has begun (T-280). */
export type PastTurn = { promptId: string; startedAt: string; origin: string | null; requests: number };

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
};

export type ReadResult = {
  state: LogState;
  usage: UsageItem[];
  misses: number;
  /** Where the read began: with the session, what makes the key of its misses. */
  start: number;
};

const MAX_READ = 64 * 1024 * 1024;

export function readNew(from: LogState): ReadResult {
  // Read again after an older hook: the same keys, so nothing counts twice.
  const log: LogState = from.own && from.own.offset !== from.offset ? { ...from, ...from.own } : from;
  let size: number;
  try {
    size = statSync(log.path).size;
  } catch {
    return { state: log, usage: [], misses: 0, start: log.offset };
  }
  // A log that shrank was replaced: start again from the top (keys keep it from counting twice).
  const start = size < log.offset ? 0 : log.offset;
  if (size === start) return { state: log, usage: [], misses: 0, start: log.offset };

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
  if (lastNewline < 0) return { state: log, usage: [], misses: 0, start: log.offset };

  const state: LogState = { ...log, turn: log.turn ? { ...log.turn, requestIds: [...log.turn.requestIds] } : null };
  const requests = new Map<string, { record: Record<string, unknown>; promptId: string | null }>();
  let misses = 0;
  let lineStart = 0;

  while (lineStart <= lastNewline) {
    const lineEnd = buf.indexOf(0x0a, lineStart);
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
        if (message && callsFoxCrew(message.content)) state.foxcrew = true;
        if (!requestId || !message) {
          misses += 1;
          break;
        }
        if (message.model === "<synthetic>") break;
        if (!isObject(message.usage) || !model(message.model) || !isoTime(record.timestamp)) {
          misses += 1;
          break;
        }
        const seen = requests.get(requestId);
        // The last record of a request carries its final usage.
        requests.set(requestId, { record, promptId: seen ? seen.promptId : (state.turn?.promptId ?? null) });
        if (state.turn && !state.turn.requestIds.includes(requestId)) state.turn.requestIds.push(requestId);
        break;
      }
      case "user": {
        const startsTurn = typeof record.promptSource === "string" || typeof record.turnOrigin === "string";
        if (!startsTurn || record.promptId === undefined) break;
        const promptId = uuid(record.promptId);
        const startedAt = isoTime(record.timestamp);
        if (!promptId || !startedAt) {
          misses += 1;
          break;
        }
        if (state.turn?.promptId !== promptId) {
          const turnOrigin = record.turnOrigin === undefined ? null : origin(record.turnOrigin);
          if (record.turnOrigin !== undefined && !turnOrigin) misses += 1;
          if (state.turn) {
            const { requestIds, ...was } = state.turn;
            state.past = [...(state.past ?? []), { ...was, requests: requestIds.length }].slice(-PAST_TURNS);
          }
          state.turn = { promptId, startedAt, origin: turnOrigin, requestIds: [] };
        }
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

  const usage: UsageItem[] = [];
  for (const [requestId, r] of requests) {
    // The state read so far: the session's name may have come in this very read (T-102).
    const item = toUsage({ ...log, sessionName: state.sessionName }, requestId, r.record, r.promptId);
    if (item) usage.push(item);
    else misses += 1;
  }

  state.offset = start + lastNewline + 1;
  state.own = { offset: state.offset, turn: state.turn };
  state.updatedAt = new Date().toISOString();
  return { state, usage, misses, start };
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
