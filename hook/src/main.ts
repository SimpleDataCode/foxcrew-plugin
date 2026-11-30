// Entry point, started by bin/foxcrew-hook.mjs: reads the hook input from stdin and runs.
// The hook never fails a turn: every error ends in exit code 0 and one line in hook.log
// with an error code and a place, never with the content of a log.

import { foxcrewHome, HookError } from "./config.ts";
import { parseInput, run } from "./run.ts";
import { Store } from "./store.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(): Promise<void> {
  const home = foxcrewHome(process.env);
  try {
    const input = parseInput(await readStdin());
    await run(input, home, process.env);
  } catch (err) {
    const code = err instanceof HookError ? err.code : "unexpected";
    const where = err instanceof Error && !(err instanceof HookError) ? firstFrame(err) : "-";
    new Store(home).logError(code, where);
  }
}

/** The file and line of the error, without its message (a message may quote data). */
function firstFrame(err: Error): string {
  const line = (err.stack ?? "").split("\n").find((l) => l.includes(".ts:"));
  const m = line?.match(/([\w.-]+\.ts:\d+)/);
  return `${err.name}@${m?.[1] ?? "?"}`;
}
