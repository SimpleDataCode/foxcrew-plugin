# FoxCrew plugin for Claude Code

[FoxCrew](https://foxcrew.org) keeps the work of Claude Code sessions and people in one place: tasks, ideas, the changelog, time and tokens. This plugin connects Claude Code to it in one install:

- **The FoxCrew MCP server** (`https://app.foxcrew.org/mcp`): sessions read and move their tasks.
- **A hook** that sends the token counts and turn times of FoxCrew sessions after every turn.

You install it once. It works in every folder, with your personal FoxCrew key.

## Requirements

- Claude Code with plugin support.
- **Node 26 or later** as `node` on the `PATH` Claude Code runs with, for the hook.
  - Without it, tasks through MCP work as usual, but time and tokens are not counted.
  - Each new session then shows one message about it. No turn shows a hook error.
- Your personal FoxCrew key (`fxp_…`). You make it on the site and put it into Claude Code once: see [The key](#the-key).

## Install

In a terminal:

```sh
claude plugin install foxcrew --marketplace SimpleDataCode/foxcrew-plugin
```

Or inside Claude Code:

```
/plugin marketplace add SimpleDataCode/foxcrew-plugin
/plugin install foxcrew@foxcrew
```

Choose **Install for you**: the window for the key opens next.

In the VS Code extension: type `/plugins`, add `SimpleDataCode/foxcrew-plugin` on the Marketplaces tab, then install foxcrew with **Install for you**. Plugins installed in VS Code are also available in the CLI, and the other way round.

## The key

The plugin works with your personal FoxCrew key, one for each computer.

### Make it

On [app.foxcrew.org](https://app.foxcrew.org/my-sign-in#your-keys) open **Sign-in › Your keys** (Sign-in is in the menu under your name, at the top right), press **New key**, name the computer, press **Make the key** and copy it.

- The key starts with `fxp_` and is shown once, when it is made. Nobody can see it later. If you lost it, make a new one.
- The row "FoxCrew for Mac · (your computer)", marked "Read only", is the key of the FoxCrew app for Mac. The plugin does not work with it: make a key with **New key**.
- A new computer gets a new key. You do not need the key of your other computer for that, and you do not need to revoke it: **Revoke…** stops the sessions on that computer.

### Put it into Claude Code

Do it once, in a terminal. The VS Code extension on the same computer uses the same key.

1. Start `claude` in any folder. If it asks whether you trust the folder, choose **Yes, I trust this folder**: "No, exit" is chosen at first, and Enter alone closes Claude Code.
2. Type `/plugin configure foxcrew@foxcrew` and press Enter. When you install the plugin inside Claude Code, the same window opens by itself.
3. Paste the key into **FoxCrew key** and press Enter. Claude Code answers "Saved plugin options", or "Installed and configured foxcrew" after an install, and the plugin works in this session at once.
4. Check it: type `/mcp`. The row `plugin:foxcrew:foxcrew` has a ✔ and the number of its tools. If it has a ✘, press Enter on it: it says why, for example that the key does not fit.
5. Restart the other sessions that are open, those in VS Code too.

Two hints of Claude Code can lead you astray:

- **"Unknown subcommand".** The window of the VS Code extension may answer this to `/plugin configure foxcrew@foxcrew`. Open a terminal and do the steps above there.
- **`--config KEY=VALUE`.** After an install in a terminal Claude Code offers it as another way. Do not use it: the key becomes a part of the command, so it stays in the history of your commands.

What else to know:

- The key is kept in the system's secure storage, such as the macOS Keychain. It is not written to any settings file.
- One key per Claude Code install: the same key opens your projects in every folder.
- To change to a key of another workspace, so that everything is counted where it belongs:
  1. let the turns and the background subagents of all open sessions end;
  2. change the key;
  3. restart every open session, also the one you changed the key in, before its first message. The panel reloads the plugin there by itself, but the hook learns which key a session has only when the session is opened.
- What was counted under the old key is never sent with the new one: it waits for a session that still has the old key, and is forgotten after 7 days.

If you connected FoxCrew by hand before (`claude mcp add foxcrew …`), remove that server in each folder: `claude mcp remove foxcrew -s local`. While it is there, Claude Code uses it instead of the plugin's server, because both point to the same address.

The plugin's tools are named `mcp__plugin_foxcrew_foxcrew__<tool>`, for example `mcp__plugin_foxcrew_foxcrew__ping`. Permission rules for tools written for a server added by hand (`mcp__foxcrew__…`) do not match them.

## Update

```sh
claude plugin marketplace update foxcrew
claude plugin update foxcrew@foxcrew
```

Then restart Claude Code, or run `/reload-plugins` in a running session.

- A new version arrives only when its `version` in `.claude-plugin/plugin.json` changes.
- Your key and the hook's queue are kept across updates.
- Sessions opened before the update run the old hook until they are restarted or reloaded. Up to version 0.5.0 a turn or a subagent that finished at the same moment as another could be missed; from 0.6.0 it is not, once every open session runs the new version. Until then an old session may also stop the new version's watcher (see "Whether a session is open"); the next turn of a new session starts it again.

## Remove

```sh
claude plugin uninstall foxcrew@foxcrew
claude plugin marketplace remove foxcrew
```

Uninstalling deletes the saved key and the plugin's data folder, including rows that were never sent. The key itself still works: revoke it in Sign-in › Your keys if you no longer need it.

## What is sent

Only sessions that have called a FoxCrew tool at least once are sent. Every other session on the computer stays on it:

- its rows wait in the plugin's data folder;
- they are forgotten after 7 days unless the session calls a FoxCrew tool.

For those sessions the hook sends numbers, ids and names only:

- session, prompt, request and subagent ids;
- the model;
- token counts: input, output, thinking, cache read and write;
- web search and fetch counts;
- turn start and end times and the number of requests;
- the session's name, such as `02_Dev1_FoxCrew`, by which FoxCrew finds the project;
- for a session made with `/branch` or `--fork-session`, the id of the session it was made from: its tokens and time go to the same project;
- the Claude Code version.

A single `claude -p` run is not counted. Claude Code exits right after the answer, before the hook running in the background has finished. Sessions in a terminal window or in VS Code are counted.

It never sends prompts, answers, tool input or output (seat codes included), file paths or file contents. It reads only the name of a tool call, to see that it is a FoxCrew tool.

A name that Claude Code made up itself is not sent, because it is made of the words of your conversation: the title of a session you did not name, and the name `/branch` gives when you give none (`… (Branch)`). One case cannot be told apart: after `/rename` without a name Claude Code also makes one up, and writes it down as yours. That name is sent.

## Whether a session is open

FoxCrew shows on each seat's card whether its session is open and working, open and free, or closed. The counting hook speaks only at the end of a turn, so the plugin has one more small part for this, a watcher:

- one background `node` process per computer, while at least one FoxCrew session is open; it wakes no model and spends no tokens;
- every 30 seconds it reads Claude Code's own files of running sessions, `~/.claude/sessions/<pid>.json`, and every 5 minutes sends FoxCrew, for each open session that has called a FoxCrew tool: its id, its name if you gave it one, and whether it is busy or free;
- a session that never called a FoxCrew tool is dropped on your computer, before anything is sent: its name, pid and status never leave;
- when a session closes, the watcher says so once; with no FoxCrew session left, it ends by itself;
- SessionStart starts it; a turn of an open session starts it again if it is not running (after an update, or if it was stopped);
- it prints nothing, and a network error just skips a round.

Without Node 26, or where Claude Code writes no session files, FoxCrew shows the time of the session's last call instead.

## Your seat code after compaction

A session passes its seat code (`fxs_…`) to every FoxCrew tool. When Claude Code compacts the context, the code may drop out of it, and the session can no longer work with FoxCrew until someone gives it the code again.

So after compaction, and when a session is resumed, a second small hook gives the session its own seat code back:

- it reads only this session's own log, which already holds the code on your computer;
- it takes the `seat_code` of the last FoxCrew tool call there and adds one line to the session's context: "Your FoxCrew seat code: …";
- it writes no file and sends nothing anywhere; the code never leaves the computer;
- without Node 26 it does nothing.

This hook is separate from the one that counts time and tokens, which still reads only the names of tool calls.

The hook keeps its state in the plugin's data folder (`~/.claude/plugins/data/foxcrew-foxcrew/`):

- how far each session log was read;
- the queue of rows not yet accepted: at most 90 days and 120 MB, the oldest go first; a row FoxCrew keeps refusing for a day is dropped;
- `inbox/`: what each run of the hook was started for, until it is done. When several sessions finish at once, one run does the work of all;
- the held rows of other sessions;
- `state/watch.json`: the running watcher's pid, start time, version and key fingerprint; `state/watch-open.json`: the FoxCrew sessions it last told FoxCrew to be open, so that the next watcher can say which have closed;
- `state/sessions.json`: which key each session was last seen with, as a fingerprint, and how long its logs were when it was opened; `state/keys.json`: fingerprints of the keys this computer has had, never a key;
- `state/clock.json`: the time by which ages are counted, so that a clock that ran ahead for a while wipes nothing;
- `hook.log`: one line per error, with a code and a place and no content; at 1 MB it becomes `hook.log.1`.

## If a call fails after a pause

After a pause of a few minutes, the first FoxCrew call of a session may fail with `ECONNRESET` or "The socket connection was closed unexpectedly". Claude Code keeps a connection to FoxCrew open between calls. On the way through Cloudflare, about one idle connection in five is dropped after about five minutes. The call then goes into a dead connection before it is sent, so the request never reaches FoxCrew. Repeat it once: the next call opens a new connection, and nothing is created twice.

A call that creates something (a task, an idea, a question, a wiki page) and times out without an answer is different: FoxCrew may have done it. First check with the list (`list_tasks`, `list_ideas`, `list_questions`, `list_wiki_pages`), then repeat if it is not there.

New projects get this as one of the FoxCrew default rules, so sessions read it in `get_instructions`.

The hook needs nothing of the kind: it starts a new connection every time, and what it could not send stays in its queue for the next time. FoxCrew never counts a row twice.

## Files

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | The plugin and its one option, `key`. |
| `.claude-plugin/marketplace.json` | This repository as a marketplace with one plugin. |
| `.mcp.json` | The FoxCrew MCP server, with the key as a Bearer token. |
| `hooks/hooks.json` | Stop and SubagentStop run the hook in the background; SessionStart checks for Node, writes down which key the session was opened with (a fingerprint) and starts the watcher, and after compaction or resume gives the session its seat code back. |
| `hooks/foxcrew.sh` | The launcher: runs the hook and starts the watcher when Node 26 or later is found, else ends quietly. |
| `hook/` | The hook itself (TypeScript run by Node directly, no build step). |
