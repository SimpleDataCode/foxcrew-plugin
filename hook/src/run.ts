// One run of the hook, on Stop or SubagentStop. It first writes down what it was started for, a
// request in inbox/, and only then tries the lock (T-280). A run that finds the lock busy ends at
// once: its request is done by the run that holds the lock, which looks into inbox/ once more
// after letting the lock go, or by the next run. The run that holds the lock:
// 1. reads the new part of the log of every request, and adds the turn row of every Stop;
// 2. reads the new tails of the other logs it already knows (a session closed right after its
//    last turn is collected here by the next run of any session);
// 3. appends the rows to the queue of the project (under the plugin, only rows of sessions that
//    called a FoxCrew tool; the others wait in pending/);
// 4. saves the read offsets, then removes the requests that are done. In this order a run that
//    dies in between loses nothing: the same rows are read again under the same keys;
// 5. tries to send every queue.

import { createHash } from "node:crypto";
import { missKey, turnKey, type Item, type TurnItem } from "./batch.ts";
import { HookError, isObject, loadConfig, loadEnvFile, pluginSetup, projectFor, type Config } from "./config.ts";
import { sendProject, tidyQueue, type SendOutcome } from "./send.ts";
import { Store } from "./store.ts";
import { readNew, type LogState, type ReadResult } from "./transcript.ts";
import { agentId, agentType, isoTime, KEY_VAR, PLUGIN_KEY, PLUGIN_PREFIX, PROJECT_KEY, uuid } from "./values.ts";

/** The whole sending part of a run stays well inside the 60 s after which a lock counts as stale. */
const SEND_BUDGET_MS = 30_000;
/** How many times one run takes the lock again for requests that came while it worked. */
export const MAX_PASSES = 5;
/** Requests that cannot be done yet (the log has no such turn) wait this long, and no more than this many. */
export const REQUEST_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_REQUESTS = 1000;

export type HookInput = {
  hook_event_name: string;
  session_id: string;
  transcript_path: string;
  cwd: string;
  prompt_id?: string;
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string;
};

/** What a run was started for, as inbox/ keeps it: ids, the path of the log and the queue. Never a key. */
type Request = {
  v: 1;
  event: "Stop" | "SubagentStop";
  /** The queue the rows belong to, as the run that was started for them worked it out. */
  keyVar: string;
  session_id: string;
  /** The log to read: the session's, or the subagent's. */
  log: string;
  prompt_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  /** When the event fired: the end of the turn. */
  at: string;
};

/** A request read back is checked like the hook's own input; null when it is not one. */
function parseRequest(data: unknown): Request | null {
  if (!isObject(data) || data.v !== 1 || (data.event !== "Stop" && data.event !== "SubagentStop")) return null;
  const sessionId = uuid(data.session_id);
  const at = isoTime(data.at);
  if (!sessionId || !at || typeof data.log !== "string" || !data.log) return null;
  if (typeof data.keyVar !== "string" || !KEY_VAR.test(data.keyVar)) return null;
  return {
    v: 1,
    event: data.event,
    keyVar: data.keyVar,
    session_id: sessionId,
    log: data.log,
    prompt_id: uuid(data.prompt_id),
    agent_id: agentId(data.agent_id),
    agent_type: agentType(data.agent_type),
    at,
  };
}

export type RunResult = {
  status: "done" | "skipped" | "locked";
  sent: Record<string, SendOutcome>;
};

export function parseInput(raw: string): HookInput {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new HookError("input_invalid_json");
  }
  if (
    !isObject(data) ||
    typeof data.hook_event_name !== "string" ||
    typeof data.session_id !== "string" ||
    typeof data.transcript_path !== "string" ||
    typeof data.cwd !== "string"
  ) {
    throw new HookError("input_invalid");
  }
  // Ids from Claude Code are checked like everything else that may leave the computer.
  const sessionId = uuid(data.session_id);
  if (!sessionId) throw new HookError("input_invalid_session_id");
  const path = (k: string) => (typeof data[k] === "string" && data[k] ? (data[k] as string) : undefined);
  return {
    hook_event_name: data.hook_event_name,
    session_id: sessionId,
    transcript_path: data.transcript_path,
    cwd: data.cwd,
    prompt_id: uuid(data.prompt_id) ?? undefined,
    agent_id: agentId(data.agent_id) ?? undefined,
    agent_type: agentType(data.agent_type) ?? undefined,
    agent_transcript_path: path("agent_transcript_path"),
  };
}

export async function run(input: HookInput, home: string, env: NodeJS.ProcessEnv, now: () => Date = () => new Date()): Promise<RunResult> {
  // Started by the plugin: the key comes from Claude Code, not from ~/.foxcrew.
  const plugin = pluginSetup(env);
  const config: Config = plugin ? plugin.config : loadConfig(home);
  const isSubagent = input.hook_event_name === "SubagentStop";
  if (input.hook_event_name !== "Stop" && !isSubagent) return { status: "skipped", sent: {} };

  // Under the plugin every folder counts; otherwise the project is the configured folder the
  // session started in (cwd if Claude Code does not say).
  const project = plugin ? config.projects[0] : projectFor(config, env.CLAUDE_PROJECT_DIR || input.cwd);
  const store = new Store(home);
  store.ensure();
  const log = isSubagent ? input.agent_transcript_path : input.transcript_path;
  if (project && log) {
    store.putRequest({
      v: 1,
      event: isSubagent ? "SubagentStop" : "Stop",
      keyVar: project.keyVar,
      session_id: input.session_id,
      log,
      prompt_id: input.prompt_id ?? null,
      agent_id: isSubagent ? (input.agent_id ?? null) : null,
      agent_type: isSubagent ? (input.agent_type ?? null) : null,
      at: now().toISOString(),
    } satisfies Request);
  }

  const result: RunResult = { status: "locked", sent: {} };
  const deadline = Date.now() + SEND_BUDGET_MS;
  let waiting = new Set<string>();
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // A run that found the lock busy after this one last looked has left its request here.
    if (pass > 0 && (Date.now() >= deadline || store.requestNames().every((n) => waiting.has(n)))) break;
    if (!store.lock()) break;
    try {
      result.status = "done";
      const c = collect(store, config, plugin?.keyVar ?? null, now);
      waiting = c.waiting;
      const keys = plugin ? plugin.keys : { ...loadEnvFile(home), ...pickKeys(env, config) };
      // Only a value shaped like a key is ever put into Authorization: under the plugin a
      // person's or a project key, otherwise a project key.
      const shape = plugin ? PLUGIN_KEY : PROJECT_KEY;
      for (const p of config.projects) {
        // The service did not answer a moment ago: the next run tries again.
        if (pass > 0 && result.sent[p.keyVar] === "kept") continue;
        const key = keys[p.keyVar];
        const valid = key !== undefined && shape.test(key) ? key : undefined;
        result.sent[p.keyVar] = await sendProject(store, p.keyVar, config.url, valid, deadline, now().getTime());
        if (result.sent[p.keyVar] === "no_key" && pass === 0) store.logError("no_key", p.keyVar);
      }
      // A queue of another key got rows here: it is sent by that key's own runs, but its limits hold.
      for (const p of c.queues) if (!config.projects.some((own) => own.keyVar === p)) tidyQueue(store, p, now().getTime());
    } finally {
      store.unlock();
    }
  }
  return result;
}

/** Steps 1-4: every request and every known log, into the queues. Under the lock. */
function collect(store: Store, config: Config, pluginVar: string | null, now: () => Date): { waiting: Set<string>; queues: string[] } {
  store.sweep();
  // Requests of the other kind of run (the plugin's and a hook installed by hand may share the
  // folder) are left to it.
  const ours = (keyVar: string) => (pluginVar ? keyVar.startsWith(PLUGIN_PREFIX) : config.projects.some((p) => p.keyVar === keyVar));
  const requests: { name: string; r: Request }[] = [];
  const waiting = new Map<string, number>();
  for (const name of store.requestNames()) {
    const r = parseRequest(store.readRequest(name));
    if (!r) {
      store.logError("request_invalid", "-");
      store.dropRequest(name);
    } else if (ours(r.keyVar)) requests.push({ name, r });
    else waiting.set(name, Date.parse(r.at));
  }

  // By the time of the event: the names of two files of one millisecond say nothing.
  requests.sort((a, b) => Date.parse(a.r.at) - Date.parse(b.r.at));

  // Logs of folders no longer in the config are forgotten. Under the plugin a new key takes
  // the logs over where they were read up to: what was read before is never sent again, and
  // rows queued under the old key are never sent with the new one (another person or
  // workspace may own it).
  const stored = Object.entries(store.readLogs()).filter(([, l]) => ours(l.project));
  const logs: Record<string, LogState> = Object.fromEntries(pluginVar ? stored.map(([p, l]) => [p, { ...l, project: pluginVar }]) : stored);
  const read: { project: string; sessionId: string; items: Item[] }[] = [];

  /** The new part of one log; a log that cannot be read is left as it was and stops nothing. */
  const readLog = (log: LogState): Item[] => {
    store.touchLock();
    let r: ReadResult;
    try {
      r = readNew(log);
    } catch (err) {
      store.logError("log_unreadable", err instanceof Error && "code" in err ? String(err.code) : "-");
      logs[log.path] = log;
      return [];
    }
    logs[log.path] = r.state;
    return r.misses > 0 ? [...r.usage, miss(log, r.start, r.misses, now())] : r.usage;
  };

  const byLog = Map.groupBy(requests, ({ r }) => r.log);
  const done: string[] = [];
  for (const [path, list] of byLog) {
    const [first] = list;
    const last = list.at(-1);
    if (!first || !last) continue;
    const known: LogState = logs[path] ?? {
      path,
      project: last.r.keyVar,
      sessionId: first.r.session_id,
      agentId: first.r.agent_id,
      agentType: first.r.agent_type,
      offset: 0,
      sessionName: null,
      ccVersion: null,
      turn: null,
      updatedAt: first.r.at,
    };
    // The queue is the one of the run that asked, whatever key this run has.
    read.push({ project: last.r.keyVar, sessionId: known.sessionId, items: readLog({ ...known, project: last.r.keyVar }) });
    const state = logs[path] ?? known;
    for (const { name, r } of list) {
      if (r.event === "Stop") {
        const turn = turnRow(state, r);
        if (!turn) {
          // The log has not caught up with the event yet: a later run finds the turn.
          waiting.set(name, Date.parse(r.at));
          continue;
        }
        read.push({ project: r.keyVar, sessionId: known.sessionId, items: [turn] });
      }
      done.push(name);
    }
  }

  // Tails of the other known logs.
  for (const [path, log] of Object.entries(logs)) {
    if (!byLog.has(path)) read.push({ project: log.project, sessionId: log.sessionId, items: readLog(log) });
  }

  const queues = new Map<string, Item[]>();
  const add = (p: string, items: Item[]) => {
    if (items.length > 0) queues.set(p, [...(queues.get(p) ?? []), ...items]);
  };
  const released: { keyVar: string; sessionId: string }[] = [];
  if (pluginVar) {
    // Only sessions that have called a FoxCrew tool leave the computer (T-091). The rows of
    // the others wait in pending/ and are forgotten after 7 days; once a session calls a
    // FoxCrew tool, its rows from before go to the queue too.
    const foxcrew = new Set(Object.values(logs).filter((l) => l.foxcrew).map((l) => l.sessionId));
    const held = new Map<string, { keyVar: string; sessionId: string }>();
    for (const r of [...read, ...Object.values(logs).map((l) => ({ project: l.project, sessionId: l.sessionId, items: [] }))]) {
      if (foxcrew.has(r.sessionId)) {
        add(r.project, r.items);
        held.set(`${r.project} ${r.sessionId}`, { keyVar: r.project, sessionId: r.sessionId });
      } else store.appendPending(r.project, r.sessionId, r.items);
    }
    for (const h of held.values()) {
      const items = store.readPending(h.keyVar, h.sessionId);
      if (items.length === 0) continue;
      // Before the rows just read: of two rows with one key the later one is right.
      queues.set(h.keyVar, [...items, ...(queues.get(h.keyVar) ?? [])]);
      released.push(h);
    }
  } else {
    for (const r of read) add(r.project, r.items);
  }

  for (const [p, items] of queues) store.appendSpool(p, items);
  store.writeLogs(logs);
  // What is in the queue is safe: now the held rows and the requests may go.
  for (const h of released) store.dropPending(h.keyVar, h.sessionId);
  if (pluginVar) store.prunePlugin(pluginVar);
  for (const name of done) store.dropRequest(name);

  // Requests that no run could do: the too old ones, and the oldest over the limit.
  const left = [...waiting].sort((a, b) => a[1] - b[1]);
  const gone = left.filter(([, at], i) => now().getTime() - at > REQUEST_KEEP_MS || i < left.length - MAX_REQUESTS);
  for (const [name] of gone) {
    store.dropRequest(name);
    waiting.delete(name);
  }
  if (gone.length > 0) store.logError("request_dropped", String(gone.length));
  return { waiting: new Set(waiting.keys()), queues: [...queues.keys()] };
}

/** The turn a Stop ended: the prompt it names, else the last one begun by then. Null: not in the log yet. */
function turnRow(log: LogState, r: Request): TurnItem | null {
  const turns = [...(log.past ?? []), ...(log.turn ? [{ ...log.turn, requests: log.turn.requestIds.length }] : [])];
  const ended = Date.parse(r.at);
  const turn = turns.findLast((t) => (r.prompt_id ? t.promptId === r.prompt_id : !(Date.parse(t.startedAt) > ended)));
  if (!turn) return null;
  const started = Date.parse(turn.startedAt);
  return {
    kind: "turn",
    key: turnKey(log.sessionId, turn.promptId),
    session_id: log.sessionId,
    prompt_id: turn.promptId,
    session_name: log.sessionName,
    origin: turn.origin,
    started_at: turn.startedAt,
    ended_at: r.at,
    wall_ms: Number.isFinite(started) ? Math.max(0, ended - started) : 0,
    requests: turn.requests,
    cc_version: log.ccVersion,
  };
}

/** The key names the read, not the moment: a run that died and is done again counts its misses once. */
function miss(log: LogState, start: number, count: number, at: Date): Item {
  const nonce = createHash("sha256").update(`${log.sessionId}\n${log.agentId ?? ""}\n${start}`).digest("hex").slice(0, 8);
  return { kind: "parse_miss", key: missKey(log.sessionId, log.updatedAt, nonce), session_id: log.sessionId, at: at.toISOString(), count };
}

/** Keys may also come from the environment Claude Code runs in. */
function pickKeys(env: NodeJS.ProcessEnv, config: Config): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of config.projects) {
    const v = env[p.keyVar];
    if (v) out[p.keyVar] = v;
  }
  return out;
}
