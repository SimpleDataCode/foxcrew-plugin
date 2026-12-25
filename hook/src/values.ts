// Checks of every value that may leave the computer. Field names alone are not enough: a
// log could carry text in any field, so each value must look like what it claims to be.
// A value that fails is dropped (and counted as a parse miss); it is never sent.

import { isAbsolute } from "node:path";

// The shapes Claude Code writes (counted on real logs in the T-013 review, round 2):
// session and prompt ids are uuids, request ids are "req_" + base62, agent ids are hex.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^req_[A-Za-z0-9]{1,40}$/;
const AGENT_ID = /^[0-9a-f]{1,32}$/i;
const MODEL = /^claude-[a-z0-9.-]{1,60}(?:\[[a-z0-9]{1,8}\])?$/;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.]{1,16})?$/;
const ORIGIN = /^[a-z][a-z_]{0,31}$/;
// The reasoning effort Claude Code writes on each model request (T-100).
const EFFORT = /^(?:low|medium|high|xhigh|max)$/;
const AGENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
// The one free field: a session name such as "03_Dev2_FoxCrew" or "04_Check&Test". Letters,
// digits, spaces and . _ - & + # , ( ) only, at most 64 characters.
const SESSION_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._\-&+#,()]{0,63}$/u;
export const PROJECT_KEY = /^fxk_[A-Za-z0-9_-]{43}$/;
// The key of the plugin option (T-091): a person's key (fxp_, T-094) or a project key.
export const PLUGIN_KEY = /^fx[kp]_[A-Za-z0-9_-]{43}$/;
/** Of the two the person's: only a person can answer a permission request (T-415). */
export const PERSON_KEY = /^fxp_/;
// The plugin's queue and logs are named after the key's fingerprint, never the key.
export const PLUGIN_PREFIX = "FOXCREW_PLUGIN_";
// A FoxCrew tool, as the plugin's MCP server names it or as a server added by hand under the
// name "foxcrew". Only the name of a tool call is read, never its input (T-091).
export const FOXCREW_TOOL = /^mcp__(?:plugin_foxcrew_foxcrew|foxcrew)__[A-Za-z0-9_]{1,64}$/;
// Project keys live only in variables named FOXCREW_*, so an unrelated API_KEY is never sent.
export const KEY_VAR = /^FOXCREW_[A-Z0-9_]{1,64}$/;

export function uuid(v: unknown): string | null {
  return typeof v === "string" && UUID.test(v) ? v : null;
}

export function requestId(v: unknown): string | null {
  return typeof v === "string" && REQUEST_ID.test(v) ? v : null;
}

export function agentId(v: unknown): string | null {
  return typeof v === "string" && AGENT_ID.test(v) ? v : null;
}

/**
 * The path of a session's log: whole, and to a .jsonl. Not held to one folder: a session may have a
 * folder of its own (CLAUDE_CONFIG_DIR), and its log is read by a run of any other session.
 */
export function logPath(v: unknown): string | null {
  return typeof v === "string" && isAbsolute(v) && v.endsWith(".jsonl") ? v : null;
}

/** A timestamp, re-written as ISO 8601 UTC; anything that does not parse is null. */
export function isoTime(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 40) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function model(v: unknown): string | null {
  return typeof v === "string" && MODEL.test(v) ? v : null;
}

export function semver(v: unknown): string | null {
  return typeof v === "string" && SEMVER.test(v) ? v : null;
}

/** The effort of a request; anything else is null, never a parse miss (older logs have none). */
export function effort(v: unknown): string | null {
  return typeof v === "string" && EFFORT.test(v) ? v : null;
}

export function origin(v: unknown): string | null {
  return typeof v === "string" && ORIGIN.test(v) ? v : null;
}

export function agentType(v: unknown): string | null {
  return typeof v === "string" && AGENT_TYPE.test(v) ? v : null;
}

export function sessionName(v: unknown): string | null {
  return typeof v === "string" && SESSION_NAME.test(v) ? v : null;
}

/** The last guard before the network: every string sent must be short and plain. */
const WIRE_STRING = /^[\p{L}\p{N} ._:+\-[\]&#,()]{0,200}$/u;
export function safeWireValue(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v === "number") return Number.isFinite(v);
  return typeof v === "string" && WIRE_STRING.test(v);
}

/** True when a message's content holds a call of a FoxCrew tool; only the tool's name is read. */
export function callsFoxCrew(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (c) =>
        typeof c === "object" && c !== null && (c as { type?: unknown }).type === "tool_use" && typeof (c as { name?: unknown }).name === "string" && FOXCREW_TOOL.test((c as { name: string }).name),
    )
  );
}
