#!/usr/bin/env node
// Launcher of the seat-code hook (src/seat.ts, T-098), run by the plugin on SessionStart after
// compaction or resume. Plain JavaScript, like bin/foxcrew-hook.mjs: on a Node without
// TypeScript type stripping it ends at once with code 0 and says nothing.

const major = Number(String(process.versions.node).split(".")[0]);

if (!(major >= 26)) {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
} else {
  import("../src/seat.ts")
    .then((m) => m.main())
    .catch(() => undefined)
    .finally(() => process.exit(0));
}
