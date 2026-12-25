// What of a permission request leaves the computer (T-415), and its fingerprint. docs/hook-contract.md, "Permission
// requests". Lengths are JavaScript's `length`, here and in the service.

import { createHash } from "node:crypto";
import { isObject } from "./config.ts";

/** The questions a session asks in words, not a permission: they stay in its window. */
const NEVER_ASKED: readonly string[] = ["AskUserQuestion", "ExitPlanMode"];

/** An input this long is shown whole on the page and may be allowed there. */
export const ALLOW_LENGTH = 20_000;
/** Of a longer input only the beginning is sent. */
export const SENT_LENGTH = 200_000;
const TOOL_LENGTH = 200;
const CWD_LENGTH = 4096;

/**
 * Keys, seat codes and passes of FoxCrew. What stands around one is not looked at, on purpose: in a JSON string a new line is
 * written \n, so a code after it stands behind the letter n.
 */
const CODES = /fx[a-z]_[A-Za-z0-9_-]{43}/g;
export const mask = (text: string): string => text.replace(CODES, (code) => `${code.slice(0, 4)}***`);

export type PermissionText = {
  tool: string;
  cwd: string;
  /** JSON.stringify of the tool's input, masked and, when it is very long, cut. */
  input: string;
  inputLength: number;
  /** Of what is sent. */
  fingerprint: string;
  /** Whether the person can see all of it on the page. Only then may their Allow be given to Claude Code. */
  whole: boolean;
};

export const fingerprintOf = (tool: string, cwd: string, input: string): string => createHash("sha256").update(JSON.stringify([tool, cwd, input]), "utf8").digest("hex");

/** The service keeps it as it is: no NUL, no half of a surrogate pair. In `input` JSON.stringify writes them as escapes. */
const plain = (v: unknown, longest: number): v is string => typeof v === "string" && v.length <= longest && !v.includes("\0") && v.isWellFormed();

/** The text of a request, from the hook's input as Claude Code gave it; null: this one is not for FoxCrew. */
export function permissionText(asked: Record<string, unknown>): PermissionText | null {
  // Of a helper inside the session: while a hook waits, its question is not in the window at all.
  if (asked.agent_id !== undefined && asked.agent_id !== null) return null;
  const tool = asked.tool_name;
  if (!plain(tool, TOOL_LENGTH) || tool.trim() === "" || NEVER_ASKED.includes(tool)) return null;
  if (!isObject(asked.tool_input) || typeof asked.cwd !== "string") return null;
  const cwd = mask(asked.cwd);
  if (!plain(cwd, CWD_LENGTH)) return null;
  const all = mask(JSON.stringify(asked.tool_input));
  const input = cut(all, SENT_LENGTH);
  return { tool, cwd, input, inputLength: all.length, fingerprint: fingerprintOf(tool, cwd, input), whole: all.length <= ALLOW_LENGTH };
}

/** The beginning of a text; one character fewer when the cut would fall inside a surrogate pair. */
function cut(text: string, length: number): string {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}
