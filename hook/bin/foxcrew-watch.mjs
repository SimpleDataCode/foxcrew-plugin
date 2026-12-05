#!/usr/bin/env node
// Launcher of the «alive» watcher (src/watch.ts, T-172), plugin only. `ensure` (SessionStart, and
// the counting hook after Stop) starts the watcher in the background unless it runs; `run` is the
// watcher itself. Plain JavaScript, like bin/foxcrew-hook.mjs: on a Node without TypeScript type
// stripping it ends at once with code 0. It never prints anything.

const major = Number(String(process.versions.node).split(".")[0]);
const mode = process.argv[2];

if (!(major >= 26)) {
  process.exit(0);
} else {
  import("../src/watch.ts")
    .then((m) => m.main(mode))
    .catch(() => undefined)
    .finally(() => process.exit(0));
}
