#!/usr/bin/env node
// Launcher of the FoxCrew hook. Plain JavaScript on purpose: on a Node without TypeScript
// type stripping (before Node 26) it exits quietly with code 0 instead of failing every turn.
// It also drains stdin so Claude Code never blocks on a full pipe.

// FOXCREW_HOOK_NODE_VERSION exists only so the tests can check the old-Node path.
const version = process.env.FOXCREW_HOOK_NODE_VERSION || process.versions.node;
const major = Number(String(version).split(".")[0]);

if (!(major >= 26)) {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
} else {
  import("../src/main.ts")
    .then((m) => m.main())
    .catch(() => undefined)
    .finally(() => process.exit(0));
}
