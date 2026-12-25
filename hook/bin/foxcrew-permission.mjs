#!/usr/bin/env node
// Launcher of the PermissionRequest hook (src/permission.ts, T-415), run by the plugin. Plain JavaScript, like
// bin/foxcrew-hook.mjs: on a Node without TypeScript type stripping it ends at once with code 0 and says nothing, and
// the question stays in the session's window.

const major = Number(String(process.versions.node).split(".")[0]);

if (!(major >= 26)) {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
} else {
  import("../src/permission.ts")
    .then((m) => m.main())
    .catch(() => undefined)
    .finally(() => process.exit(0));
}
