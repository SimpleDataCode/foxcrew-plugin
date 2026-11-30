// Sends a project's queue to the service (docs/hook-contract.md): POST /api/hook/usage with the
// project key as a Bearer token. 200 with {accepted, keys} removes exactly those keys from the
// queue; any other answer or no answer keeps the queue; 401 stops retries until the address
// or the key changes.

import { createHash } from "node:crypto";
import { BATCH_FIELDS, CLIENT, ITEM_FIELDS, type Batch, type Item } from "./batch.ts";
import { safeWireValue } from "./values.ts";
import type { Store } from "./store.ts";

export const ENDPOINT = "/api/hook/usage";
const BATCH_SIZE = 500;
const TIMEOUT_MS = 5_000;
const MAX_ROUNDS = 20;

export type SendOutcome = "sent" | "empty" | "kept" | "unauthorized" | "blocked" | "no_key";

export function fingerprint(url: string, key: string): string {
  return createHash("sha256").update(`${url}\n${key}`).digest("hex");
}

/** Copies only the listed fields: whatever else an item may carry never leaves. */
export function toWire(items: Item[]): Batch {
  const wire = items
    .filter((item) => Object.hasOwn(ITEM_FIELDS, item.kind))
    .map((item) => {
      const out: Record<string, unknown> = {};
      for (const f of ITEM_FIELDS[item.kind]) out[f] = (item as Record<string, unknown>)[f] ?? null;
      return out as Item;
    })
    // Last guard: an item with any value that is not short and plain is not sent.
    .filter((item) => Object.values(item).every(safeWireValue));
  const batch: Batch = { v: 1, client: CLIENT, sent_at: new Date().toISOString(), items: wire };
  const clean: Record<string, unknown> = {};
  for (const f of BATCH_FIELDS) clean[f] = batch[f];
  return clean as Batch;
}

export async function sendProject(
  store: Store,
  project: string,
  url: string,
  key: string | undefined,
  deadline: number = Date.now() + 30_000,
): Promise<SendOutcome> {
  if (!key) return "no_key";
  const fp = fingerprint(url, key);
  const blocked = store.blockedFingerprint(project);
  if (blocked === fp) return "blocked";
  if (blocked) store.clearBlocked(project);

  // Turn rows first: they carry the session name by which the service finds the project of
  // the session's other rows, so they must not wait behind a long queue (T-091, T-094).
  const all = store.readSpool(project);
  let queue = [...all.filter((i) => i.kind === "turn"), ...all.filter((i) => i.kind !== "turn")];
  if (queue.length === 0) return "empty";

  for (let round = 0; round < MAX_ROUNDS && queue.length > 0; round++) {
    const left = deadline - Date.now();
    if (left < 500) return "kept";
    // Each round renews the lock, so a long send is never taken for a dead run.
    store.touchLock();
    const chunk = queue.slice(0, BATCH_SIZE);
    let res: Response;
    try {
      res = await fetch(url + ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(toWire(chunk)),
        signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, left)),
      });
    } catch {
      return "kept";
    }
    if (res.status === 401) {
      store.setBlocked(project, fp);
      return "unauthorized";
    }
    if (res.status !== 200) return "kept";
    let accepted: Set<string>;
    try {
      const body = (await res.json()) as { keys?: unknown };
      accepted = new Set(Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string") : []);
    } catch {
      return "kept";
    }
    queue = queue.filter((item) => !accepted.has(item.key));
    store.writeSpool(project, queue);
    // The service took none of this batch: leave the rest for the next run.
    if (!chunk.some((c) => accepted.has(c.key))) return "kept";
  }
  return queue.length === 0 ? "sent" : "kept";
}
