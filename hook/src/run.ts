// One run of the hook, on Stop or SubagentStop:
// 1. read the new part of this session's (or subagent's) log;
// 2. on Stop, add the turn row;
// 3. read the new tails of the other logs it already knows (a session closed right after its
//    last turn is collected here by the next run of any session);
// 4. append the rows to the project's queue (under the plugin, only rows of sessions that
//    called a FoxCrew tool; the others wait in pending/) and try to send every queue;
// 5. save the read offsets.

import { randomBytes } from "node:crypto";
import { missKey, turnKey, type Item, type TurnItem } from "./batch.ts";
import { HookError, isObject, loadConfig, loadEnvFile, pluginSetup, projectFor, type Config } from "./config.ts";
import { sendProject, type SendOutcome } from "./send.ts";
import { Store } from "./store.ts";
import { readNew, type LogState } from "./transcript.ts";
import { agentId, agentType, PLUGIN_KEY, PLUGIN_PREFIX, PROJECT_KEY, uuid } from "./values.ts";

/** The whole sending part of a run stays well inside the 60 s after which a lock counts as stale. */
const SEND_BUDGET_MS = 30_000;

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
  if (!store.lock()) return { status: "locked", sent: {} };

  try {
    // Logs of folders no longer in the config are forgotten. Under the plugin a new key takes
    // the logs over where they were read up to: what was read before is never sent again, and
    // rows queued under the old key are never sent with the new one (another person or
    // workspace may own it).
    const stored = Object.entries(store.readLogs());
    const logs: Record<string, LogState> = plugin
      ? Object.fromEntries(stored.filter(([, l]) => l.project.startsWith(PLUGIN_PREFIX)).map(([p, l]) => [p, { ...l, project: plugin.keyVar }]))
      : Object.fromEntries(stored.filter(([, l]) => config.projects.some((p) => p.keyVar === l.project)));
    const read: { project: string; sessionId: string; items: Item[] }[] = [];

    if (project) {
      const path = isSubagent ? input.agent_transcript_path : input.transcript_path;
      if (path) {
        const known: LogState = logs[path] ?? {
          path,
          project: project.keyVar,
          sessionId: input.session_id,
          agentId: isSubagent ? (input.agent_id ?? null) : null,
          agentType: isSubagent ? (input.agent_type ?? null) : null,
          offset: 0,
          sessionName: null,
          ccVersion: null,
          turn: null,
          updatedAt: now().toISOString(),
        };
        const r = readNew(known);
        logs[path] = r.state;
        const items: Item[] = [...r.usage];
        if (r.misses > 0) items.push(miss(input.session_id, r.misses, now()));
        if (!isSubagent) {
          const turn = turnRow(r.state, input, now());
          if (turn) items.push(turn);
        }
        read.push({ project: project.keyVar, sessionId: known.sessionId, items });
      }
    }

    // Tails of the other known logs.
    const current = isSubagent ? input.agent_transcript_path : input.transcript_path;
    for (const [path, log] of Object.entries(logs)) {
      if (path === current) continue;
      const r = readNew(log);
      logs[path] = r.state;
      const items: Item[] = [...r.usage];
      if (r.misses > 0) items.push(miss(log.sessionId, r.misses, now()));
      read.push({ project: log.project, sessionId: log.sessionId, items });
    }

    const byProject = new Map<string, Item[]>();
    const add = (p: string, items: Item[]) => byProject.set(p, [...(byProject.get(p) ?? []), ...items]);
    const released: string[] = [];
    if (plugin) {
      // Only sessions that have called a FoxCrew tool leave the computer (T-091). The rows of
      // the others wait in pending/ and are forgotten after 7 days; once a session calls a
      // FoxCrew tool, its rows from before go to the queue too.
      const foxcrew = new Set(Object.values(logs).filter((l) => l.foxcrew).map((l) => l.sessionId));
      for (const r of read) {
        if (foxcrew.has(r.sessionId)) add(r.project, r.items);
        else store.appendPending(plugin.keyVar, r.sessionId, r.items);
      }
      for (const sessionId of foxcrew) {
        const held = store.readPending(plugin.keyVar, sessionId);
        if (held.length > 0) {
          add(plugin.keyVar, held);
          released.push(sessionId);
        }
      }
    } else {
      for (const r of read) add(r.project, r.items);
    }

    for (const [p, items] of byProject) store.appendSpool(p, items);
    // Held rows and offsets are dropped and saved once the rows are safely in the queue.
    if (plugin) {
      for (const sessionId of released) store.dropPending(plugin.keyVar, sessionId);
      store.prunePlugin(plugin.keyVar);
    }
    store.writeLogs(logs);

    const keys = plugin ? plugin.keys : { ...loadEnvFile(home), ...pickKeys(env, config) };
    // Only a value shaped like a key is ever put into Authorization: under the plugin a
    // person's or a project key, otherwise a project key.
    const shape = plugin ? PLUGIN_KEY : PROJECT_KEY;
    const sent: Record<string, SendOutcome> = {};
    const deadline = Date.now() + SEND_BUDGET_MS;
    for (const p of config.projects) {
      const key = keys[p.keyVar];
      const valid = key !== undefined && shape.test(key) ? key : undefined;
      sent[p.keyVar] = await sendProject(store, p.keyVar, config.url, valid, deadline);
      if (sent[p.keyVar] === "no_key") store.logError("no_key", p.keyVar);
    }
    return { status: "done", sent };
  } finally {
    store.unlock();
  }
}

function turnRow(log: LogState, input: HookInput, at: Date): TurnItem | null {
  const turn = log.turn;
  if (!turn) return null;
  // Stop names the prompt it ends; a different current turn means the log has not caught up yet.
  if (input.prompt_id && input.prompt_id !== turn.promptId) return null;
  const started = Date.parse(turn.startedAt);
  const ended = at.getTime();
  return {
    kind: "turn",
    key: turnKey(log.sessionId, turn.promptId),
    session_id: log.sessionId,
    prompt_id: turn.promptId,
    session_name: log.sessionName,
    origin: turn.origin,
    started_at: turn.startedAt,
    ended_at: at.toISOString(),
    wall_ms: Number.isFinite(started) ? Math.max(0, ended - started) : 0,
    requests: turn.requestIds.length,
    cc_version: log.ccVersion,
  };
}

function miss(sessionId: string, count: number, at: Date): Item {
  const iso = at.toISOString();
  return { kind: "parse_miss", key: missKey(sessionId, iso, randomBytes(4).toString("hex")), session_id: sessionId, at: iso, count };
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
