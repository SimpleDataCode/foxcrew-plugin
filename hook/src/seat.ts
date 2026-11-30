// The seat code after compaction (T-098, plugin only). A session passes its seat code to every
// FoxCrew tool; when the context is compacted, the code may be lost from it. On SessionStart
// with source "compact" or "resume", this reads the session's own log from the end, finds the
// seat_code of the last FoxCrew tool call and gives it back to the session as context.
//
// It writes no file and sends nothing: the code is already in the session's own log on this
// computer and goes back only into that session. It is a script of its own; the counting hook
// (run.ts) still reads only the names of tool calls.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { isObject } from "./config.ts";
import { FOXCREW_TOOL, uuid } from "./values.ts";

export const SEAT_CODE = /^fxs_[A-Za-z0-9_-]{43}$/;
const CHUNK = 1024 * 1024;
const MAX_READ = 256 * 1024 * 1024;

export type SeatInput = { hook_event_name: string; source?: string; session_id: string; transcript_path: string };

/** The seat code of the last FoxCrew tool call in this session's log, or null. */
export function lastSeatCode(sessionId: string, transcriptPath: string): string | null {
  // Only this session's own log: Claude Code names it after the session id.
  if (!uuid(sessionId) || basename(transcriptPath) !== `${sessionId}.jsonl`) return null;
  let fd: number;
  try {
    fd = openSync(transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    let end = fstatSync(fd).size;
    const stop = Math.max(0, end - MAX_READ);
    let carry = Buffer.alloc(0);
    // From the end backwards, one chunk at a time; a line cut by a chunk waits for the rest.
    while (end > stop) {
      const start = Math.max(stop, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      let data = Buffer.concat([buf, carry]);
      carry = Buffer.alloc(0);
      if (start > stop) {
        // The first line may begin in the chunk before: keep its bytes for the next round.
        const nl = data.indexOf(0x0a);
        carry = nl < 0 ? data : data.subarray(0, nl);
        data = nl < 0 ? Buffer.alloc(0) : data.subarray(nl + 1);
      }
      const lines = data.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const code = seatCodeIn(lines[i] ?? "", sessionId);
        if (code) return code;
      }
      end = start;
    }
    return carry.length ? seatCodeIn(carry.toString("utf8"), sessionId) : null;
  } finally {
    closeSync(fd);
  }
}

/** The seat code of the last FoxCrew call in one log line of this session, or null. */
function seatCodeIn(line: string, sessionId: string): string | null {
  if (!line.includes('"seat_code"')) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(record) || record.type !== "assistant" || record.sessionId !== sessionId) return null;
  const message = isObject(record.message) ? record.message : null;
  if (!message || !Array.isArray(message.content)) return null;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const c: unknown = message.content[i];
    if (!isObject(c) || c.type !== "tool_use" || typeof c.name !== "string" || !FOXCREW_TOOL.test(c.name)) continue;
    const input = isObject(c.input) ? c.input : null;
    const code = input && typeof input.seat_code === "string" ? input.seat_code : null;
    if (code && SEAT_CODE.test(code)) return code;
  }
  return null;
}

/** The hook's answer on stdout, or "" when there is nothing to give back. */
export function answer(raw: string): string {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return "";
  }
  if (!isObject(input) || input.hook_event_name !== "SessionStart") return "";
  if (input.source !== "compact" && input.source !== "resume") return "";
  if (typeof input.session_id !== "string" || typeof input.transcript_path !== "string") return "";
  const code = lastSeatCode(input.session_id, input.transcript_path);
  if (!code) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: `Your FoxCrew seat code: ${code}. Pass it as seat_code in every FoxCrew tool call.`,
    },
  });
}

export async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    const out = answer(Buffer.concat(chunks).toString("utf8"));
    if (out) process.stdout.write(out + "\n");
  } catch {
    // Never a hook error: without an answer the session just goes on.
  }
}
