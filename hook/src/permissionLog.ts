// The session's own log while a permission hook waits (T-415): has the call it waits for begun, or been refused, without it?
// A person may press Yes in the session's window, or another hook may answer: Claude Code tells the waiting hook nothing.
//
// Claude Code 2.1.358 writes `call-started` into the log the moment a call is allowed, before it runs, with the number of the
// call, the tool and its input. A call that was refused has only a `tool_result`, and the tool and the input stand in the
// `tool_use` of that number. The hook's own input has no number, so a call is known by its tool and input. The `tool_use` may
// come later than the hook: Claude Code writes it once the model has finished its answer.
//
// `call-started` is an inner record of Claude Code. A log without it, of another shape, or one that cannot be read says
// nothing, and the hook waits on as usual: Claude Code itself takes the first answer and leaves the later one.
//
// Only the kind of a record, the number, the tool and the input are read; nothing of it is sent or written anywhere.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { isObject } from "./config.ts";
import { callsFoxCrew, uuid } from "./values.ts";

const PIECE = 1024 * 1024;
/** What was before the hook is read this far back: the calls that are still going on stand near the end. */
const BACK = 16 * PIECE;
const NEWLINE = 0x0a;

/** Whole lines of a file from `from` on, till `take` says true; gives where the last of them ends. A line still being written waits. */
function wholeLines(fd: number, from: number, to: number, take: (line: Buffer) => unknown): number {
  let rest = Buffer.alloc(0);
  let done = from;
  for (let at = from; at < to; ) {
    const piece = Buffer.alloc(Math.min(PIECE, to - at));
    const got = readSync(fd, piece, 0, piece.length, at);
    if (got === 0) break;
    at += got;
    const data = Buffer.concat([rest, piece.subarray(0, got)]);
    let start = 0;
    for (let end = data.indexOf(NEWLINE); end >= 0; end = data.indexOf(NEWLINE, start)) {
      const enough = take(data.subarray(start, end));
      done += end + 1 - start;
      start = end + 1;
      if (enough === true) return done;
    }
    rest = data.subarray(start);
  }
  return done;
}

/** The record of a line that has one of the words; undefined when it is not one. */
function recordOf(line: Buffer, words: readonly string[]): Record<string, unknown> | undefined {
  if (!words.some((word) => line.includes(word))) return undefined;
  try {
    const record: unknown = JSON.parse(line.toString("utf8"));
    return isObject(record) ? record : undefined;
  } catch {
    return undefined;
  }
}

const contentOf = (record: Record<string, unknown>): unknown => (isObject(record.message) ? record.message.content : undefined);

/** Whether a FoxCrew tool was called in this log, `from` on (the rule of the batches, T-091). Only names of tools are read. */
export function logCallsFoxCrew(path: string, sessionId: string, from: number): boolean {
  let found = false;
  try {
    const fd = openLog(path, sessionId);
    try {
      const { size } = fstatSync(fd);
      wholeLines(fd, from <= size ? from : 0, size, (line) => {
        const record = recordOf(line, ["mcp__plugin_foxcrew_foxcrew__", "mcp__foxcrew__"]);
        found = record !== undefined && callsFoxCrew(contentOf(record));
        return found;
      });
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return found;
}

/** Only this session's own log: Claude Code names it after the session. */
function openLog(path: string, sessionId: string): number {
  if (!uuid(sessionId) || basename(path) !== `${sessionId}.jsonl`) throw new Error("not the log of this session");
  return openSync(path, "r");
}

/** The same value in the same words, whatever the order of its fields. */
function wordsOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(wordsOf).join()}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, v]) => `${JSON.stringify(name)}:${wordsOf(v)}`)
    .join()}}`;
}

export class CallLog {
  private fd: number | null = null;
  private at = 0;
  private found = false;
  /** Calls that have begun or have a result. */
  private readonly settled = new Set<string>();
  private readBefore = false;
  /** Calls by their number: is it the tool and the input that the hook waits for. */
  private readonly calls = new Map<string, boolean>();
  private readonly path: string;
  private readonly sessionId: string;
  private readonly tool: string;
  private readonly input: string;
  private readonly startedAt: number;

  /** `startedAt`: when the hook began, by the wall clock. */
  constructor(path: string, sessionId: string, tool: string, input: unknown, startedAt: number) {
    this.path = path;
    this.sessionId = sessionId;
    this.tool = tool;
    this.input = wordsOf(input);
    this.startedAt = startedAt;
  }

  /** Whether the call has begun or was refused without the hook, as far as the log says. The first time it learns what was before. */
  begun(): boolean {
    if (this.found) return true;
    try {
      this.fd ??= openLog(this.path, this.sessionId);
      const { size } = fstatSync(this.fd);
      const first = !this.readBefore;
      this.readBefore = true;
      if (first) this.at = Math.max(0, size - BACK);
      // A shorter file is another one: it says nothing of this call.
      if (size > this.at) this.at = wholeLines(this.fd, this.at, size, (line) => this.read(line, first));
    } catch {
      // It cannot be read now.
    }
    return this.found;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  private isOurs = (name: unknown, input: unknown): boolean => name === this.tool && wordsOf(input) === this.input;

  private read(line: Buffer, before: boolean): void {
    const record = recordOf(line, ["call-started", "tool_use"]);
    if (!record) return;
    if (record.type === "call-started") {
      // While the hook was starting, a person may have answered already.
      const late = before && typeof record.timestamp === "string" && Date.parse(record.timestamp) >= this.startedAt;
      if (typeof record.toolUseId === "string") this.settle(record.toolUseId, before && !late, () => this.isOurs(record.name, record.input));
      return;
    }
    const content = contentOf(record);
    if (!Array.isArray(content)) return;
    for (const part of content as unknown[]) {
      if (!isObject(part)) continue;
      if (part.type === "tool_use" && typeof part.id === "string") {
        const ours = this.isOurs(part.name, part.input);
        this.calls.set(part.id, ours);
        // Its result came first: the model was still writing.
        if (ours && this.early.delete(part.id)) this.found = true;
      }
      if (part.type === "tool_result" && typeof part.tool_use_id === "string") {
        const id = part.tool_use_id;
        this.settle(id, before, () => {
          if (!this.calls.has(id)) this.early.add(id);
          return this.calls.get(id) === true;
        });
      }
    }
  }

  /** New results whose call the log has not named yet. */
  private readonly early = new Set<string>();

  private settle(id: string, before: boolean, ours: () => boolean): void {
    if (this.settled.has(id)) return;
    this.settled.add(id);
    if (!before && ours()) this.found = true;
  }
}
