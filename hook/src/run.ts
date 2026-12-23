// One run of the hook, on Stop or SubagentStop. It first writes down what it was started for, a
// request in inbox/, and only then tries the lock (T-280). A run that finds the lock busy ends at
// once: its request is done by the run that holds the lock, which looks into inbox/ once more
// after letting the lock go, or by the next run. On SessionStart, under the plugin, the request says
// which key the session was opened with, and that is all (T-301). The run that holds the lock:
// 1. reads the new part of the log of every request, and adds the turn row of every Stop;
// 2. reads the new tails of the other logs it already knows (a session closed right after its
//    last turn is collected here by the next run of any session);
// 3. appends the rows to the queue of the project (under the plugin, only rows of sessions that
//    called a FoxCrew tool; the others wait in pending/);
// 4. saves the read offsets, then removes the requests that are done. In this order a run that
//    dies in between loses nothing: the same rows are read again under the same keys;
// 5. tries to send every queue.

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { missKey, turnKey, type Item, type TurnItem } from "./batch.ts";
import { HookError, isObject, loadConfig, loadEnvFile, pluginSetup, projectFor, type Config } from "./config.ts";
import { sendProject, tidyQueue, type SendOutcome } from "./send.ts";
import { grew, keyAfter, marksOf, maybeCopy, ownerOf, parseMarks, sizeAt, type KeyEvent, type Marks, type ReadLog, type SessionKey } from "./owner.ts";
import { requestNumber, Store } from "./store.ts";
import { outgoing, pastTurn, readNew, sourcesOf, type Copied, type LogState, type PastTurn, type ReadResult } from "./transcript.ts";
import { agentId, agentType, isoTime, KEY_VAR, logPath, PLUGIN_KEY, PLUGIN_PREFIX, PROJECT_KEY, uuid } from "./values.ts";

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
  /** SessionStart: how the session began. */
  source?: string;
};

/** What a run was started for, as inbox/ keeps it: ids, the path of the log and the queue. Never a key. */
type Request = {
  v: 1;
  event: "Stop" | "SubagentStop" | "SessionStart";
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
  /** How long the session's logs were then; null: not known, or written by a hook before 0.7.0 (T-301). */
  marks: Marks | null;
  /** SessionStart: a new session, with an empty log of its own. */
  fresh: boolean;
};

/** A request read back is checked like the hook's own input; null when it is not one. */
function parseRequest(data: unknown): Request | null {
  if (!isObject(data) || data.v !== 1 || (data.event !== "Stop" && data.event !== "SubagentStop" && data.event !== "SessionStart")) return null;
  const sessionId = uuid(data.session_id);
  const at = isoTime(data.at);
  const log = logPath(data.log);
  if (!sessionId || !at || !log) return null;
  if (typeof data.keyVar !== "string" || !KEY_VAR.test(data.keyVar)) return null;
  return {
    v: 1,
    event: data.event,
    keyVar: data.keyVar,
    session_id: sessionId,
    log,
    prompt_id: uuid(data.prompt_id),
    agent_id: agentId(data.agent_id),
    agent_type: agentType(data.agent_type),
    at,
    marks: parseMarks(data.marks),
    fresh: data.fresh === true,
  };
}

export type RunResult = {
  /** "noted": a session was opened, and that is written down. */
  status: "done" | "skipped" | "locked" | "noted";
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
    source: path("source"),
  };
}

export async function run(input: HookInput, home: string, env: NodeJS.ProcessEnv, now: () => Date = () => new Date()): Promise<RunResult> {
  // Started by the plugin: the key comes from Claude Code, not from ~/.foxcrew.
  const plugin = pluginSetup(env);
  const config: Config = plugin ? plugin.config : loadConfig(home);
  const isSubagent = input.hook_event_name === "SubagentStop";
  // Only the plugin has a key that may change under a session; it does not wait for anything here.
  const opens = plugin !== null && input.hook_event_name === "SessionStart";
  if (input.hook_event_name !== "Stop" && !isSubagent && !opens) return { status: "skipped", sent: {} };

  // Under the plugin every folder counts; otherwise the project is the configured folder the
  // session started in (cwd if Claude Code does not say).
  const project = plugin ? config.projects[0] : projectFor(config, env.CLAUDE_PROJECT_DIR || input.cwd);
  const store = new Store(home);
  store.ensure();
  const log = isSubagent ? input.agent_transcript_path : input.transcript_path;
  if (project && log) {
    const request: Request = {
      v: 1,
      event: opens ? "SessionStart" : isSubagent ? "SubagentStop" : "Stop",
      keyVar: project.keyVar,
      session_id: input.session_id,
      log,
      prompt_id: input.prompt_id ?? null,
      agent_id: isSubagent ? (input.agent_id ?? null) : null,
      agent_type: isSubagent ? (input.agent_type ?? null) : null,
      at: now().toISOString(),
      marks: marksOf(input.transcript_path, log),
      fresh: opens && (input.source === "startup" || input.source === "clear"),
    };
    store.putRequest(request, opens ? "open" : "", now().getTime());
  }
  if (opens) return { status: "noted", sent: {} };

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
        result.sent[p.keyVar] = await sendProject(store, p.keyVar, config.url, valid, deadline, now().getTime(), c.sources);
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
function collect(store: Store, config: Config, pluginVar: string | null, now: () => Date): { waiting: Set<string>; queues: string[]; sources: Map<string, string | null> } {
  store.sweep();
  store.confirmClock(now().getTime());
  // Requests of the other kind of run (the plugin's and a hook installed by hand may share the
  // folder) are left to it.
  const ours = (keyVar: string) => (pluginVar ? keyVar.startsWith(PLUGIN_PREFIX) : config.projects.some((p) => p.keyVar === keyVar));
  const requests: Asked[] = [];
  const looked = new Set<string>();
  const waiting = new Map<string, number>();
  // Not removed, and not a reason to look into inbox/ again in this run.
  const stuck: string[] = [];
  const drop = (name: string) => void (store.dropRequest(name) || stuck.push(name));
  /** The requests that have come since the last look, in their order. */
  const look = (): Asked[] => {
    const come: Asked[] = [];
    for (const name of store.requestNames()) {
      if (looked.has(name)) continue;
      looked.add(name);
      const r = parseRequest(store.readRequest(name));
      if (!r) {
        store.logError("request_invalid", "-");
        drop(name);
      } else if (ours(r.keyVar)) {
        come.push({ name, r, e: { keyVar: r.keyVar, n: requestNumber(name), at: Date.parse(r.at), marks: r.marks, opened: r.event === "SessionStart", turned: r.event === "Stop", fresh: r.fresh } });
      } else waiting.set(name, Date.parse(r.at));
    }
    // The names of two files of one number say nothing.
    come.sort((a, b) => a.e.n - b.e.n || a.e.at - b.e.at);
    requests.push(...come);
    return come;
  };
  const asked = look();

  // Logs of folders no longer in the config are forgotten. Under the plugin a log keeps the key it
  // was last known under: another key takes over only what is its own (owner.ts). Rows queued under
  // one key are never sent with another (another person or workspace may own it).
  const logs: Record<string, LogState> = Object.fromEntries(Object.entries(store.readLogs((n) => store.logError("log_state_invalid", String(n)))).filter(([, l]) => ours(l.project)));
  const knownKey = new Map(Object.entries(logs).map(([path, l]) => [path, l.project]));

  // The logs somebody asked for, then the tails of the other known ones.
  const byLog = Map.groupBy(asked, ({ r }) => r.log);
  const before = new Map<string, LogState>();
  const parts: { log: ReadLog; items: Item[]; places: Map<string, number>; copied: Copied[] }[] = [];
  for (const path of new Set([...byLog.keys(), ...Object.keys(logs)])) {
    const first = byLog.get(path)?.[0]?.r;
    const known = logs[path];
    if (!known && !first) continue;
    const state: LogState = known ?? {
      path,
      project: first?.keyVar ?? "",
      sessionId: first?.session_id ?? "",
      agentId: first?.agent_id ?? null,
      agentType: first?.agent_type ?? null,
      offset: 0,
      sessionName: null,
      ccVersion: null,
      turn: null,
      updatedAt: first?.at ?? now().toISOString(),
    };
    // A log that cannot be read is left as it was and stops nothing.
    let read: ReadResult = { state, usage: [], copied: [], misses: 0, start: state.offset, places: new Map(), file: null };
    store.touchLock();
    try {
      read = readNew(state);
    } catch (err) {
      store.logError("log_unreadable", err instanceof Error && "code" in err ? String(err.code) : "-");
    }
    before.set(path, state);
    logs[path] = read.state;
    parts.push({
      log: { path, agent: state.agentId !== null, known: knownKey.get(path) ?? null, size: read.file?.size ?? 0, ino: read.file?.ino ?? null },
      items: read.misses > 0 ? [...read.usage, miss(state, read.start, read.misses, now())] : read.usage,
      places: read.places,
      copied: read.copied,
    });
  }

  const sources = sourcesOf(Object.values(logs));
  // A subagent may end before the session's first request is in its log. Until then nobody can say of whom it is a branch.
  const untold = new Set(parts.flatMap(({ log }) => (log.agent || log.ino === null ? [] : [logs[log.path]?.sessionId ?? ""])).filter((id) => !sources.has(id)));

  // Once more, after the logs: a session opened with another key meanwhile has told so before it
  // wrote a row, so no row read above is of a key that is not known here. What came now is done next.
  look();
  const sessions = pluginVar ? store.readSessions((n) => store.logError("session_state_invalid", String(n))) : new Map<string, SessionKey>();
  const keys = pluginVar ? store.seeKeys([...knownKey.values(), ...requests.map(({ r }) => r.keyVar)]) : new Set<string>();
  const bySession = Map.groupBy(requests, ({ r }) => r.session_id);
  const readLogs = new Map(parts.map(({ log }) => [log.path, log]));

  /** `by`: the session in whose log they were, which is not always the one they are of. */
  const read: { project: string; sessionId: string; by: string; items: Item[] }[] = [];
  const done: Asked[] = [];
  let unowned = 0;
  /** Sessions with no log of their own here that have called FoxCrew. */
  const calling = new Set<string>();
  const renewed = new Map<string, SessionKey>();
  /** The last opening of every session read here, and whether the copies in its logs say that they are copies. */
  const openings = new Map<string, { opened: KeyEvent; marked: boolean }>();
  for (const [sessionId, own] of Map.groupBy(parts, ({ log }) => logs[log.path]?.sessionId ?? "")) {
    const was = sessions.get(sessionId) ?? null;
    const told = bySession.get(sessionId) ?? [];
    const events = newEvents(told, was, readLogs, logs);
    const last = keyAfter(was, events);
    const opened = passed(last?.opened ?? null, own.map(({ log }) => log), logs);
    // Then the copies in its subagents' logs say it too.
    const marked = own.some(({ log }) => logs[log.path]?.marked === true);
    if (opened) openings.set(sessionId, { opened, marked });
    for (const { log, items, places, copied } of own) {
      const state = logs[log.path];
      if (!state) continue;
      if (last) state.project = last.keyVar;
      const ends = told.filter((q) => q.r.log === log.path && !q.e.opened).map((q) => {
        const turn = turnOf(state, q, log);
        return { e: q.e, prompt: turn?.promptId ?? null, place: turn?.last?.place ?? turn?.place ?? 0 };
      });
      const owner = ownerOf(log, { was, events, ends, several: keys.size > 1 });
      const rows = items.flatMap((i) => (i.kind === "usage" ? [{ item: i, row: { place: places.get(i.key) ?? 0, marked, at: Date.parse(i.at), prompt: i.prompt_id } }] : []));
      const owners = new Map(rows.map(({ item, row }) => [item.key, owner(row)]));
      // Its first turn has not ended: then it will be known which rows are its own and which a copy.
      if (!log.agent && opened && !last?.turned && rows.some(({ item, row }) => owners.get(item.key) === null && maybeCopy(opened, log, row))) {
        const from = before.get(log.path);
        if (from) logs[log.path] = { ...from, project: state.project, ...(state.foxcrew ? { foxcrew: true } : {}) };
        continue;
      }
      // Records that could not be read have no time: they are of the log's other rows, when those are of one key.
      const all = new Set(owners.size > 0 ? owners.values() : was || log.known || keys.size < 2 ? [was?.keyVar ?? log.known, ...events.map((e) => e.keyVar)].filter((k) => k !== null) : []);
      const [one = null] = all.size === 1 ? all : [];
      for (const [project, part] of Map.groupBy(items, (i) => (owners.has(i.key) ? (owners.get(i.key) ?? null) : one))) {
        if (project) read.push({ project, sessionId, by: sessionId, items: part });
        else unowned += part.length;
      }
      for (const { sessionId: from, usage, foxcrew } of copied) {
        // The log it was copied from is read itself. When nobody has told of that log, or it is gone, these
        // are all there is of it, and nothing here says which key it had.
        if (parts.some((p) => p.log.ino !== null && logs[p.log.path]?.sessionId === from && logs[p.log.path]?.agentId === state.agentId)) continue;
        if (keys.size > 1) {
          unowned += usage.length;
          continue;
        }
        if (foxcrew) calling.add(from);
        read.push({ project: state.project, sessionId: from, by: sessionId, items: usage });
      }
    }
    if (pluginVar && last && (events.length > 0 || opened !== was?.opened)) {
      renewed.set(sessionId, { ...last, opened });
    }
  }
  for (const q of asked) {
    const { name, r } = q;
    const [state, log] = [logs[r.log], readLogs.get(r.log)];
    if (r.event === "Stop" && state && log) {
      const turn = turnOf(state, q, log);
      if (!turn) {
        // The log has not caught up with the event yet: a later run finds the turn.
        waiting.set(name, Date.parse(r.at));
        continue;
      }
      read.push({ project: r.keyVar, sessionId: state.sessionId, by: state.sessionId, items: [turnRow(state, ownTurn(turn, openings.get(state.sessionId), log), r)] });
    }
    done.push(q);
  }
  if (unowned > 0) store.logError("rows_unowned", String(unowned));

  const queues = new Map<string, Item[]>();
  /** Queues that could not be written: a folder in their place that cannot be removed, a full disk. */
  const unsaved = new Set<string>();
  const add = (p: string, items: Item[]) => {
    if (items.length > 0) queues.set(p, [...(queues.get(p) ?? []), ...items.map((i) => outgoing(i, sources))]);
  };
  const released: { keyVar: string; sessionId: string }[] = [];
  if (pluginVar) {
    // Only sessions that have called a FoxCrew tool leave the computer (T-091). The rows of
    // the others wait in pending/ and are forgotten after 7 days; once a session calls a
    // FoxCrew tool, its rows from before go to the queue too.
    const foxcrew = new Set([...calling, ...Object.values(logs).filter((l) => l.foxcrew).map((l) => l.sessionId)]);
    const held = new Map<string, { keyVar: string; sessionId: string }>();
    for (const r of [...read, ...Object.values(logs).map((l) => ({ project: l.project, sessionId: l.sessionId, items: [] }))]) {
      if (foxcrew.has(r.sessionId) && !untold.has(r.sessionId)) {
        add(r.project, r.items);
        held.set(`${r.project} ${r.sessionId}`, { keyVar: r.project, sessionId: r.sessionId });
      } else if (!store.appendPending(r.project, r.sessionId, r.items)) unsaved.add(r.project);
    }
    for (const h of held.values()) {
      const items = store.readPending(h.keyVar, h.sessionId);
      if (items.length === 0) continue;
      // Before the rows just read: of two rows with one key the later one is right.
      queues.set(h.keyVar, [...items.map((i) => outgoing(i, sources)), ...(queues.get(h.keyVar) ?? [])]);
      released.push(h);
    }
  } else {
    for (const r of read) add(r.project, r.items);
  }

  for (const [p, items] of queues) if (!store.appendSpool(p, items)) unsaved.add(p);
  // A session with rows that a queue did not take is done again by a later run, as if this one had not
  // been; the others go on.
  const again = new Set(read.filter((r) => unsaved.has(r.project)).map((r) => r.by));
  for (const [path, from] of before) if (again.has(from.sessionId)) logs[path] = from;
  store.writeLogs(logs);
  for (const id of again) renewed.delete(id);
  if (renewed.size > 0) store.writeSessions(new Map([...sessions, ...renewed]));
  // What is in the queue is safe: now the held rows and the requests may go.
  for (const h of released) if (!unsaved.has(h.keyVar)) store.dropPending(h.keyVar, h.sessionId);
  if (pluginVar) store.prunePlugin(pluginVar);
  for (const { name, r } of done) {
    if (again.has(r.session_id)) waiting.set(name, Date.parse(r.at));
    else drop(name);
  }

  // Requests that no run could do: the too old ones, and the oldest over the limit.
  const left = [...waiting].sort((a, b) => a[1] - b[1]);
  const gone = left.filter(([, at], i) => store.ages(now().getTime()) - at > REQUEST_KEEP_MS || i < left.length - MAX_REQUESTS);
  for (const [name] of gone) {
    drop(name);
    waiting.delete(name);
  }
  if (gone.length > 0) store.logError("request_dropped", String(gone.length));
  return { waiting: new Set([...waiting.keys(), ...stuck]), queues: [...queues.keys()], sources };
}

/** A request with its place in the order they came in. */
type Asked = { name: string; r: Request; e: KeyEvent };

/**
 * What tells the key of a session anew, in its order. Not the end of a turn or a subagent that is over
 * since before the last opening: its hook was slow, or its turn has only now come into the log.
 */
function newEvents(told: Asked[], was: SessionKey | null, read: Map<string, ReadLog>, logs: Record<string, LogState>): KeyEvent[] {
  let opening = was?.opened ?? null;
  const events: KeyEvent[] = [];
  for (const q of told) {
    const { r, e } = q;
    if (was && e.n <= was.n) continue;
    if (e.opened) opening = e;
    else {
      const log = read.get(r.log);
      const state = logs[r.log];
      if (log && state && r.event === "Stop") {
        const turn = turnOf(state, q, log);
        const size = opening ? sizeAt(opening, log) : null;
        if (!turn || (size !== null && turn.place !== undefined && turn.place < size)) continue;
      } else if (log && opening && !grew(opening, e, log)) continue;
    }
    events.push(e);
  }
  return events;
}

/** The opening as it is kept: of a log that was replaced since, everything read by now is from before. */
function passed(opening: KeyEvent | null, read: ReadLog[], logs: Record<string, LogState>): KeyEvent | null {
  if (!opening?.marks) return opening;
  const replaced = read.filter((log) => log.ino !== null && basename(log.path) in (opening.marks?.files ?? {}) && sizeAt(opening, log) === null);
  if (replaced.length === 0) return opening;
  const files = Object.fromEntries(replaced.map((log) => [basename(log.path), { size: logs[log.path]?.offset ?? 0, ino: log.ino ?? 0 }]));
  return { ...opening, marks: { ...opening.marks, files: { ...opening.marks.files, ...files } } };
}

/** The turn a Stop ended: the prompt it names, else the last one begun by then. Null: not in the log yet. */
function turnOf(state: LogState, { r, e }: Asked, log: ReadLog): PastTurn | null {
  const turns: PastTurn[] = [...(state.past ?? []), ...(state.turn ? [pastTurn(state.turn)] : [])];
  if (r.prompt_id) return turns.findLast((t) => t.promptId === r.prompt_id) ?? null;
  const size = sizeAt(e, log);
  return turns.findLast((t) => (size !== null && t.place !== undefined ? t.place < size : !(Date.parse(t.startedAt) > e.at))) ?? null;
}

/** The first turn of a fork made by an older Claude Code, without the copied turns that have its number (LastStart). */
function ownTurn(turn: PastTurn, session: { opened: KeyEvent; marked: boolean } | undefined, log: ReadLog): PastTurn {
  const at = Date.parse(turn.startedAt);
  if (!turn.last || !session || !(at < session.opened.at) || !maybeCopy(session.opened, log, { place: turn.place ?? 0, marked: session.marked, at, prompt: turn.promptId })) return turn;
  const { startedAt, origin, requests } = turn.last;
  return { ...turn, startedAt, origin, requests: turn.requests - requests };
}

function turnRow(log: LogState, turn: PastTurn, r: Request): TurnItem {
  const ended = Date.parse(r.at);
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
