// The PermissionRequest hook (T-415, plugin only): a session stops and asks for permission; the hook sends the request to
// FoxCrew, waits for the person and gives Claude Code their decision. The question stays in the session's window all the
// time and can be answered there: the first answer counts. The exchange with the service, step by step, is in
// docs/hook-contract.md, "Permission requests".
//
// - No text leaves the computer before the service has said that the person has switched this on.
// - Anything unclear, unknown, late or broken ends in an empty answer: nothing on stdout, code 0, and the question stays in
//   the window. The hook says "allow" in one place only (answerOf), and only after the service has said, to this very
//   request, that the person allowed it and that the hook may take it.
// - The text, the key and the pass go only in the body or in Authorization: never into an address, an argument, a file, the
//   output or hook.log.

import { randomBytes } from "node:crypto";
import { writeSync } from "node:fs";
import { CLIENT } from "./batch.ts";
import { foxcrewHome, HookError, isObject, pluginSetup } from "./config.ts";
import { CallLog, logCallsFoxCrew } from "./permissionLog.ts";
import { permissionText, type PermissionText } from "./permissionText.ts";
import { Store } from "./store.ts";
import { FOXCREW_TOOL, logPath, PERSON_KEY, uuid } from "./values.ts";
import { readSessionFiles, sessionsDir, withGivenNames } from "./watch.ts";

const PATH = "/api/hook/permission/";

/**
 * Where Claude Code runs (CLAUDE_CODE_ENTRYPOINT) when a person can answer in its window while the hook waits: the terminal and
 * the panel of VS Code. `claude -p` ("sdk-cli") has no window: it would stand still for an hour instead of being refused at
 * once. Neither does the hook wait in a place it does not know.
 */
const HAS_WINDOW: readonly unknown[] = ["cli", "claude-vscode"];

/** Seconds after which Claude Code ends the hook: the same number is `timeout` in plugin/hooks/hooks.json. */
export const TIMEOUT = 3600;

/** Every time of the hook, in milliseconds; the service has its own (app/src/core/permissionTimes.ts). */
export const TIMES = {
  /** The hook stops waiting by itself. */
  own: (TIMEOUT - 30) * 1000,
  /** A request lives at most, counted from the start of the hook. */
  life: (TIMEOUT - 60) * 1000,
  /** With less left it asks for nothing. */
  least: 60_000,
  /** One try of `ask` or `create`, and how long either is repeated. */
  ask: 3_000,
  askFor: 300_000,
  /** One `wait`: the service holds it for 20 s. */
  wait: 30_000,
  /** One `take`, how long it is repeated, and how long after the first one its answer is believed. */
  take: 5_000,
  takeFor: 60_000,
  believed: 65_000,
  leave: 1_000,
  /** Between tries that had no answer: the last one again and again. */
  tries: [1_000, 2_000, 5_000, 10_000],
  /** How often the hook looks at its clock, at the log and at Claude Code while it waits. */
  look: 1_000,
};
export type Times = typeof TIMES;

type Decision = "allow" | "deny";

/** What Claude Code reads. Never `updatedInput`, never `updatedPermissions`: it runs what the person saw, once. */
function answerOf(decision: Decision): string {
  const said = decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "The person denied this in FoxCrew." };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: said } });
}

export type Deps = {
  times: Times;
  /** Milliseconds since the hook began, also those the computer slept. */
  passed: () => number;
  /** Changes when Claude Code has gone without a word. */
  parent: () => number;
  write: (text: string) => void;
  /** Runs `stop` when Claude Code ends the hook. */
  onStop: (stop: () => void) => void;
};

/**
 * One of the two clocks may stand still while the computer sleeps, and the other may be set: the one that says more is
 * believed, for a hook that ends early leaves the question in the window, and one that ends late loses its answer.
 */
const passed = (): number => Math.max(performance.now(), Date.now() - performance.timeOrigin);

const REAL: Deps = {
  times: TIMES,
  passed,
  parent: () => process.ppid,
  write: (text) => writeSync(1, text),
  onStop: (stop) => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);
  },
};

/** Why the hook stops before it has an answer. `end`: its hour. `gone`: the question is certainly not there any more. */
type Halt = "stopped" | "end" | "gone";
class Halted extends Error {}

/** Null: no answer, or one of a service that is down or busy: to be tried again. */
type Reply = { status: number; body: unknown } | null;

/** What the hook does with a request that is over: nothing more, or it asks anew. */
type Outcome = "done" | "anew";

type Asked = { url: string; key: string; sessionId: string; sessionName: () => string | null; text: PermissionText; log: CallLog; note: (code: string, where: string) => void };

/** The whole exchange for one question of a session. Resolves when the hook may end. */
export async function exchange(asked: Asked, deps: Deps): Promise<void> {
  const { times } = deps;
  const { text } = asked;
  const halt = new AbortController();
  const stop = (why: Halt) => halt.abort(why);
  /** The request that is open now, or may be: its pass. */
  let pass: string | null = null;
  /** `take` was sent for it: the service may count the decision as given. */
  let took = false;
  /** The decision is written out: from here on only what makes Claude Code not read it matters. */
  let written = false;
  /** Passes of requests whose decision was not applied, till the service has heard it. */
  const owed: string[] = [];
  const parent = deps.parent();

  function look(): void {
    if (halt.signal.aborted) return;
    if (deps.passed() >= times.own && !written) return stop("end");
    if (deps.parent() !== parent || asked.log.begun()) stop("gone");
  }
  const alive = () => {
    if (halt.signal.aborted) throw new Halted();
  };
  const sleep = async (ms: number) => {
    alive();
    await new Promise<void>((done) => {
      const timer = setTimeout(end, ms);
      function end() {
        clearTimeout(timer);
        halt.signal.removeEventListener("abort", end);
        done();
      }
      halt.signal.addEventListener("abort", end);
    });
    alive();
  };

  async function post(step: string, more: object, ms: number, until: AbortSignal | null): Promise<Reply> {
    try {
      const limit = AbortSignal.timeout(Math.max(1, Math.ceil(ms)));
      const res = await fetch(asked.url + PATH + step, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${asked.key}` },
        body: JSON.stringify({ v: 1, client: CLIENT, session_id: asked.sessionId, ...more }),
        // A redirect is not an answer of this endpoint: the text goes to no other address.
        redirect: "manual",
        signal: until ? AbortSignal.any([until, limit]) : limit,
      });
      const body = await res.text();
      if (res.status >= 500 || res.status === 408 || res.status === 429) return null;
      let said: unknown;
      try {
        said = JSON.parse(body);
      } catch {
        // Not of this service: what it means is asked where it is read.
      }
      return { status: res.status, body: said };
    } catch {
      return null;
    }
  }
  /** One step of the exchange; nothing is asked or answered any more once the hook has to stop. */
  async function call(step: string, more: object, ms: number): Promise<Reply> {
    look();
    alive();
    const reply = await post(step, more, ms, halt.signal);
    look();
    alive();
    return reply;
  }
  /** One short try. `true` when the service has heard it. */
  const leave = async (of: string, why: "given" | "gone" | "open" | "not_applied", until: AbortSignal | null = null) =>
    (await post("leave", { pass: of, why }, times.leave, until))?.status === 200;

  const pauseAfter = (tries: number): number => times.tries[Math.min(tries, times.tries.length - 1)] ?? times.look;

  /** Calls again and again until there is an answer; null when there was none for `total` from the first try on. */
  async function repeat(total: number, run: () => Promise<Reply>): Promise<Reply> {
    const first = deps.passed();
    for (let i = 0; ; i++) {
      const reply = await run();
      if (reply) return reply;
      const pause = pauseAfter(i);
      if (deps.passed() + pause - first > total) return null;
      await sleep(pause);
    }
  }
  /** The body of a 200; null when the exchange is over with this answer. */
  function said(step: string, reply: Reply): Record<string, unknown> | null {
    if (reply?.status === 200 && isObject(reply.body)) return reply.body;
    asked.note(reply ? (reply.status === 200 ? "permission_unclear" : "permission_refused") : "permission_no_answer", reply ? `${step} ${reply.status}` : step);
    return null;
  }

  /** The hook gives up, and the question may still stand in the window: the page is told, nothing is given to Claude Code. */
  async function giveUp(of: string): Promise<Outcome> {
    await leave(of, took ? "not_applied" : "open");
    return "done";
  }
  /** An answer that is JSON and yet none of those the exchange has. */
  function unclear(step: string, of: string): Promise<Outcome> {
    asked.note("permission_unclear", step);
    return giveUp(of);
  }

  async function request(): Promise<Outcome> {
    const own = `fxr_${randomBytes(32).toString("base64url")}`;
    [pass, took] = [own, false];
    const left = () => times.life - deps.passed();
    if (left() < times.least) return "done";
    const made = await repeat(times.askFor, () =>
      call("create", {
        session_name: asked.sessionName(),
        pass: own,
        tool: text.tool,
        cwd: text.cwd,
        input: text.input,
        input_length: text.inputLength,
        seconds: Math.floor(Math.max(times.least, left()) / 1000),
      }, times.ask),
    );
    // The network is back: what an earlier request could not say.
    for (const old of [...owed]) if (await leave(old, "not_applied", halt.signal)) owed.splice(owed.indexOf(old), 1);
    alive();
    const answer = said("create", made);
    if (!answer) return made?.status === 200 ? giveUp(own) : "done";
    if (answer.request === null) {
      if (answer.why === "limit") asked.note("permission_limit", "-");
      return "done";
    }
    if (!uuid(answer.request)) return unclear("create", own);

    for (let silent = 0; ; ) {
      const began = deps.passed();
      const reply = await call("wait", { pass: own }, Math.min(times.wait, times.own - began));
      if (!reply) {
        await sleep(pauseAfter(silent++));
        continue;
      }
      silent = 0;
      const state = said("wait", reply);
      if (!state) return reply.status === 200 ? giveUp(own) : "done";
      if (state.state === "waiting") {
        const pause = typeof state.pause === "number" && state.pause > 0 ? Math.min(state.pause, 15) * 1000 : 0;
        // A service that answers at once and does not say why is not asked in a loop.
        await sleep(Math.max(pause, times.look - (deps.passed() - began), 0));
        continue;
      }
      if (state.state === "closed") return state.why === "silent" ? "anew" : "done";
      if (state.state !== "decided" || (state.decision !== "allow" && state.decision !== "deny")) return unclear("wait", own);
      // The person has seen another text than the one that would run, or not all of it.
      if (state.decision === "allow" && !(text.whole && state.fingerprint === text.fingerprint)) return unclear("fingerprint", own);
      return take(own, state.decision);
    }
  }

  async function take(own: string, decision: Decision): Promise<Outcome> {
    // The last look before the service counts the decision as given.
    look();
    alive();
    took = true;
    const first = deps.passed();
    const reply = await repeat(times.takeFor, () => call("take", { pass: own, decision, fingerprint: text.fingerprint }, Math.min(times.take, times.own - deps.passed())));
    const answer = reply && said("take", reply);
    if (answer?.taken === true && deps.passed() - first <= times.believed) {
      deps.write(`${answerOf(decision)}\n`);
      written = true;
      // Somebody may have pressed Yes in the window meanwhile. This decision cannot have begun the call: the hook has not ended.
      look();
      alive();
      await leave(own, "given", halt.signal);
      alive();
      return "done";
    }
    const anew = !reply || answer?.taken === true || (answer?.taken === false && answer.why === "silent");
    if (anew) {
      if (!reply) asked.note("permission_no_answer", "take");
      owed.push(own);
      await leave(own, "not_applied");
      return "anew";
    }
    // It said that the decision may not be taken: it knows that nothing was given.
    if (answer?.taken === false) return "done";
    return answer ? unclear("take", own) : giveUp(own);
  }

  deps.onStop(() => stop("stopped"));
  asked.log.begun();
  const looking = setInterval(look, times.look);
  try {
    look();
    const on = said("ask", await repeat(times.askFor, () => call("ask", { session_name: asked.sessionName() }, times.ask)));
    if (on?.on !== true) return;
    while ((await request()) === "anew") {
      pass = null;
      await sleep(pauseAfter(0));
    }
  } catch (err) {
    // After its hour Claude Code ends the hook, and the question stays in the window: so it does after an error of the hook.
    const gone = halt.signal.reason === "gone" || (halt.signal.reason === "stopped" && deps.passed() < times.own);
    await Promise.all([...(pass ? [leave(pass, took ? "not_applied" : gone ? "gone" : "open")] : []), ...owed.map((old) => leave(old, "not_applied"))]);
    if (!(err instanceof Halted)) throw err;
  } finally {
    clearInterval(looking);
    asked.log.close();
  }
}

/** The hook's input, checked: null when the request is not for FoxCrew, and then nothing is sent anywhere. */
export function askedOf(raw: string, env: NodeJS.ProcessEnv): Asked | null {
  const plugin = pluginSetup(env);
  const key = plugin?.keys[plugin.keyVar] ?? "";
  // A project key has no person behind it who could answer.
  if (!plugin || !PERSON_KEY.test(key) || !HAS_WINDOW.includes(env.CLAUDE_CODE_ENTRYPOINT)) return null;
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(input) || input.hook_event_name !== "PermissionRequest") return null;
  const id = uuid(input.session_id);
  const path = logPath(input.transcript_path);
  const text = permissionText(input);
  if (!id || !path || !text) return null;
  const store = new Store(foxcrewHome(env));
  // The counting hook marks a session at the end of a turn; in its first turn the log itself tells. A request for a FoxCrew
  // tool is such a call, though the log may not have it yet.
  const known = store.readLogs()[path];
  if (!FOXCREW_TOOL.test(text.tool) && !known?.foxcrew && !logCallsFoxCrew(path, id, known?.offset ?? 0)) return null;
  const sessionName = () => withGivenNames(readSessionFiles(sessionsDir(env)).filter((f) => f.sessionId === id.toLowerCase()), store).find((f) => f.name)?.name ?? null;
  return {
    url: plugin.config.url,
    key,
    sessionId: id,
    sessionName,
    text,
    log: new CallLog(path, id, text.tool, input.tool_input, performance.timeOrigin),
    note: (code, where) => store.logError(code, where),
  };
}

export async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    const asked = askedOf(Buffer.concat(chunks).toString("utf8"), process.env);
    if (asked) await exchange(asked, REAL);
  } catch (err) {
    // No key, or a wrong address: the counting hook has said so.
    if (err instanceof HookError) return;
    // The kind of the error alone: its words may quote what was asked.
    try {
      new Store(foxcrewHome(process.env)).logError("permission_failed", err instanceof Error ? err.name : "-");
    } catch {
      // The session goes on without FoxCrew.
    }
  }
}
