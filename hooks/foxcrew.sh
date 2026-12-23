#!/bin/sh
# Launcher of the FoxCrew hook inside the plugin. Plain sh on purpose: Claude Code does not
# bring Node, and the hook (../hook) needs Node 26 or later.
#   stop           Stop and SubagentStop: runs the hook when Node 26+ is on PATH; without it,
#                  ends at once with code 0, so a turn never shows a hook error.
#   session-start  SessionStart: without Node 26+, one message for the person; else silent.
#   seat           SessionStart after compaction or resume: gives the session back its own
#                  FoxCrew seat code from its own log (../hook/src/seat.ts); silent without Node.
#                  With Node 26+, session-start also writes down which key the session was opened
#                  with, as a fingerprint (../hook/src/run.ts, T-301), and starts the «alive» watcher
#                  in the background unless it runs (../hook/src/watch.ts, T-175); it prints nothing.
# The key arrives from the plugin option «key» as CLAUDE_PLUGIN_OPTION_KEY and is
# never written anywhere by this script.

FOXCREW_PLUGIN=1
FOXCREW_URL=https://app.foxcrew.org
FOXCREW_HOME=${CLAUDE_PLUGIN_DATA:-$HOME/.foxcrew/plugin}
export FOXCREW_PLUGIN FOXCREW_URL FOXCREW_HOME

here=$(dirname "$0")

node_ok() {
  v=$(node --version 2>/dev/null) || return 1
  v=${v#v}
  major=${v%%.*}
  case $major in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 26 ]
}

case $1 in
  stop)
    if node_ok; then
      exec node "$here/../hook/bin/foxcrew-hook.mjs"
    fi
    ;;
  seat)
    if node_ok; then
      exec node "$here/../hook/bin/foxcrew-seat.mjs"
    fi
    ;;
  session-start)
    if ! node_ok; then
      cat >/dev/null 2>&1
      printf '%s\n' '{"systemMessage":"FoxCrew: time and tokens are not counted on this computer: Node 26 or later was not found. Tasks through MCP work as usual. Install Node 26 (nodejs.org) and start a new session."}'
      exit 0
    fi
    node "$here/../hook/bin/foxcrew-hook.mjs" >/dev/null 2>&1
    exit 0
    ;;
esac
cat >/dev/null 2>&1
exit 0
