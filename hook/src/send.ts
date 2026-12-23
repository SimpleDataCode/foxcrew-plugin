// Sends a project's queue to the service (docs/hook-contract.md): POST /api/hook/usage with the
// project key as a Bearer token. 200 with {accepted, keys} removes exactly those keys from the
// queue; any other answer or no answer keeps the queue; 401 stops retries until the address
// or the key changes. A row the service does not take steps aside for the others and is dropped
// after enough tries; the queue has a limit by age and by size (T-280).

import { createHash } from "node:crypto";
import { BATCH_FIELDS, CLIENT, ITEM_FIELDS, type Batch, type Item } from "./batch.ts";
import { safeWireValue } from "./values.ts";
import type { Queued, Store } from "./store.ts";
import { outgoing } from "./transcript.ts";

export const ENDPOINT = "/api/hook/usage";
const BATCH_SIZE = 500;
const TIMEOUT_MS = 5_000;
/** While a long queue is sent, it is written to the disk this often, not after every batch. */
const SAVE_MS = 10_000;

const HOUR_MS = 60 * 60 * 1000;
/** Rows older than this are dropped: the service takes none older. */
export const QUEUE_MAX_AGE_MS = 90 * 24 * HOUR_MS;
/** Above this the oldest rows are dropped: about 200 000 rows, read in 1-2 s. */
export const QUEUE_MAX_BYTES = 120 * 1000 * 1000;
/** A row not taken is dropped after this many runs, but not before REFUSED_MS since the first. */
export const REFUSED_RUNS = 10;
export const REFUSED_MS = 24 * HOUR_MS;
/** A row not taken is tried again no sooner than this. */
export const RETRY_MS = HOUR_MS;
/** Requests one run may spend on halving batches answered 400 or 413 to find the bad row. */
export const MAX_SPLITS = 20;
/** Whole batches of which the service takes nothing, before it has taken any: the trouble is not in the rows. */
export const MAX_FRUITLESS = 3;

export type SendOutcome = "sent" | "empty" | "kept" | "unauthorized" | "blocked" | "no_key";

export function fingerprint(url: string, key: string): string {
  return createHash("sha256").update(`${url}\n${key}`).digest("hex");
}

/** The item as it may leave: only the listed fields; null when it may not. */
function wireItem(item: Item): Item | null {
  if (!Object.hasOwn(ITEM_FIELDS, item.kind)) return null;
  const out: Record<string, unknown> = {};
  for (const f of ITEM_FIELDS[item.kind]) out[f] = (item as Record<string, unknown>)[f] ?? null;
  // Last guard: an item with any value that is not short and plain is not sent.
  return Object.values(out).every(safeWireValue) ? (out as Item) : null;
}

/** Copies only the listed fields: whatever else an item may carry never leaves. */
export function toWire(items: Item[]): Batch {
  const wire = items.map(wireItem).filter((item) => item !== null);
  const batch: Batch = { v: 1, client: CLIENT, sent_at: new Date().toISOString(), items: wire };
  const clean: Record<string, unknown> = {};
  for (const f of BATCH_FIELDS) clean[f] = batch[f];
  return clean as Batch;
}

/** When the row happened, by the row itself; null when it does not say. */
function rowTime(item: Item): number | null {
  const ms = Date.parse(item.kind === "turn" ? item.ended_at : item.at);
  return Number.isFinite(ms) ? ms : null;
}

/** The queue without the rows that will never be taken and those over the limits. Says in hook.log how many went. */
export function tidyQueue(store: Store, project: string, now: number, maxBytes: number = QUEUE_MAX_BYTES): Queued[] {
  const all = store.readSpool(project);
  const drop = (code: string, before: Queued[], after: Queued[]) => {
    if (after.length < before.length) store.logError(code, `${project} ${before.length - after.length}`);
    return after;
  };
  // Not a row this version sends: it would stay for ever.
  let kept = drop("queue_unsendable", all, all.filter((i) => wireItem(i) !== null));
  kept = drop("queue_expired", kept, kept.filter((i) => store.ages(now) - (rowTime(i) ?? now) <= QUEUE_MAX_AGE_MS));
  const bytes = kept.map((i) => Buffer.byteLength(JSON.stringify(i)) + 1);
  let total = bytes.reduce((sum, b) => sum + b, 0);
  if (total > maxBytes) {
    const oldest = kept.map((item, n) => ({ n, at: rowTime(item) ?? 0 })).sort((x, y) => x.at - y.at || x.n - y.n);
    const gone = new Set<number>();
    for (const { n } of oldest) {
      if (total <= maxBytes) break;
      total -= bytes[n] ?? 0;
      gone.add(n);
    }
    kept = drop("queue_full", kept, kept.filter((_, n) => !gone.has(n)));
  }
  if (kept.length < all.length) store.writeSpool(project, kept);
  return kept;
}

type Answer = { kind: "taken"; keys: Set<string> } | { kind: "refused" } | { kind: "unauthorized" } | { kind: "trouble" };

async function post(url: string, key: string, rows: Queued[], timeout: number): Promise<Answer> {
  try {
    const res = await fetch(url + ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(toWire(rows)),
      // A redirect is not an answer of this endpoint: the rows go to no other address.
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401) return { kind: "unauthorized" };
      return { kind: res.status === 400 || res.status === 413 ? "refused" : "trouble" };
    }
    const body = (await res.json()) as { keys?: unknown } | null;
    if (!Array.isArray(body?.keys)) return { kind: "trouble" };
    return { kind: "taken", keys: new Set(body.keys.filter((k): k is string => typeof k === "string")) };
  } catch {
    return { kind: "trouble" };
  }
}

function batches(rows: Queued[]): Queued[][] {
  const out: Queued[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) out.push(rows.slice(i, i + BATCH_SIZE));
  return out;
}

export async function sendProject(
  store: Store,
  project: string,
  url: string,
  key: string | undefined,
  deadline: number = Date.now() + 30_000,
  now: number = Date.now(),
  sources: Map<string, string | null> = new Map(),
): Promise<SendOutcome> {
  // The limits hold for a queue that is not being sent too. A row of a hook before 0.8.0 has any name (T-333).
  const queue = tidyQueue(store, project, now).map((i): Queued => ("forked_from" in i ? i : outgoing(i, sources)));
  if (!key) return "no_key";
  const fp = fingerprint(url, key);
  const blocked = store.blockedFingerprint(project);
  if (blocked === fp) return "blocked";
  if (blocked) store.clearBlocked(project);
  if (queue.length === 0) return "empty";

  // Turn rows first: they carry the session name by which the service finds the project of
  // the session's other rows, so they must not wait behind a long queue (T-091, T-094). Rows
  // refused before go last and apart, so they never hold the others up.
  const fresh = queue.filter((i) => !i.refused);
  const again = queue.filter((i) => i.refused && !(Math.abs(now - Date.parse(i.refused.last)) < RETRY_MS));
  const work = [...batches([...fresh.filter((i) => i.kind === "turn"), ...fresh.filter((i) => i.kind !== "turn")]), ...batches(again)].map((rows) => ({ rows, half: false }));

  const taken = new Set<string>();
  /** Not taken this time; true: a refusal of the row itself, false: of a batch it was in. */
  const refused = new Map<string, boolean>();
  let splits = 0;
  let fruitless = 0;
  let savedAt = Date.now();
  let outcome: SendOutcome | null = null;

  const save = (): Queued[] => {
    const dropped: Queued[] = [];
    const rest = queue.flatMap((item): Queued[] => {
      if (taken.has(item.key)) return [];
      const own = refused.get(item.key);
      if (own === undefined) return [item];
      const was = item.refused;
      const next = { runs: was?.runs ?? 0, since: was?.since ?? null, last: new Date(now).toISOString() };
      // It counts only when the service took another row in this run: else the trouble may be the
      // service's own, and a bad release must not wipe good rows out.
      if (own && taken.size > 0) {
        next.runs += 1;
        next.since ??= next.last;
        if (next.runs >= REFUSED_RUNS && now - Date.parse(next.since) >= REFUSED_MS) {
          dropped.push(item);
          return [];
        }
      }
      return [{ ...item, refused: next }];
    });
    store.writeSpool(project, rest);
    if (dropped.length > 0) store.logError("queue_refused", `${project} ${dropped.length}`);
    return rest;
  };

  while (taken.size > 0 || fruitless < MAX_FRUITLESS) {
    const next = work.shift();
    if (!next) break;
    const left = deadline - Date.now();
    if (left < 500) break;
    // Each round renews the lock, so a long send is never taken for a dead run.
    store.touchLock();
    const chunk = next.rows;
    const answer = await post(url, key, chunk, Math.min(TIMEOUT_MS, left));
    if (answer.kind === "trouble") break;
    if (answer.kind === "unauthorized") {
      store.setBlocked(project, fp);
      outcome = "unauthorized";
      break;
    }
    if (answer.kind === "refused" && chunk.length > 1 && splits + 2 <= MAX_SPLITS) {
      splits += 2;
      const half = Math.ceil(chunk.length / 2);
      work.unshift({ rows: chunk.slice(0, half), half: true }, { rows: chunk.slice(half), half: true });
      continue;
    }
    for (const item of chunk) {
      if (answer.kind === "taken" && answer.keys.has(item.key)) taken.add(item.key);
      else refused.set(item.key, answer.kind === "taken" || chunk.length === 1);
    }
    if (!next.half) fruitless += 1;
    // The queue is written whole, so not after every batch. Rows sent and not yet struck off when a
    // run dies are sent again, which changes nothing: a known key replaces its row.
    if (Date.now() - savedAt >= SAVE_MS) {
      store.touchLock();
      store.writeSpool(project, queue.filter((i) => !taken.has(i.key)));
      savedAt = Date.now();
    }
  }
  const rest = taken.size > 0 || refused.size > 0 ? save() : queue;
  return outcome ?? (rest.length === 0 ? "sent" : "kept");
}
