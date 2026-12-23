// The batch the hook sends: numbers, ids and names only (docs/hook-contract.md).
// Every field that may leave the computer is listed here; tests check that nothing else does.

export const CLIENT = "foxcrew-hook/0.8.0";

export type UsageItem = {
  kind: "usage";
  key: string;
  session_id: string;
  agent_id: string | null;
  agent_type: string | null;
  prompt_id: string | null;
  request_id: string;
  at: string;
  model: string;
  /** The reasoning effort of the request (low … max), or null when the log does not say (T-100). */
  effort: string | null;
  /** The session's name as the log knows it when the request is read (T-102): lets the service match
   *  a session whose turns were never sent, such as one read from before the plugin. */
  session_name: string | null;
  forked_from?: string | null;
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  web_search_requests: number;
  web_fetch_requests: number;
};

export type TurnItem = {
  kind: "turn";
  key: string;
  session_id: string;
  prompt_id: string;
  session_name: string | null;
  /** The session this one was branched from (T-333); missing in a row that a hook before 0.8.0 left in the queue. */
  forked_from?: string | null;
  origin: string | null;
  started_at: string;
  ended_at: string;
  wall_ms: number;
  requests: number;
  cc_version: string | null;
};

export type ParseMissItem = {
  kind: "parse_miss";
  key: string;
  session_id: string;
  at: string;
  count: number;
};

export type Item = UsageItem | TurnItem | ParseMissItem;

export type Batch = {
  v: 1;
  client: string;
  sent_at: string;
  items: Item[];
};

export const BATCH_FIELDS = ["v", "client", "sent_at", "items"] as const;

export const ITEM_FIELDS: Record<Item["kind"], readonly string[]> = {
  usage: [
    "kind",
    "key",
    "session_id",
    "agent_id",
    "agent_type",
    "prompt_id",
    "request_id",
    "at",
    "model",
    "effort",
    "session_name",
    "forked_from",
    "input_tokens",
    "output_tokens",
    "thinking_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "web_search_requests",
    "web_fetch_requests",
  ],
  turn: [
    "kind",
    "key",
    "session_id",
    "prompt_id",
    "session_name",
    "forked_from",
    "origin",
    "started_at",
    "ended_at",
    "wall_ms",
    "requests",
    "cc_version",
  ],
  parse_miss: ["kind", "key", "session_id", "at", "count"],
};

export function usageKey(sessionId: string, requestId: string): string {
  return `u:${sessionId}:${requestId}`;
}

export function turnKey(sessionId: string, promptId: string): string {
  return `t:${sessionId}:${promptId}`;
}

export function missKey(sessionId: string, at: string, nonce: string): string {
  return `m:${sessionId}:${at}:${nonce}`;
}
