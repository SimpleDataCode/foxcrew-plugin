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
- Your personal FoxCrew key (`fxp_…`), from Settings at app.foxcrew.org.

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

In the VS Code extension: type `/plugins`, add `SimpleDataCode/foxcrew-plugin` on the Marketplaces tab, then install foxcrew with **Install for you**. Plugins installed in VS Code are also available in the CLI, and the other way round.

Claude Code asks for the key when the plugin is enabled. To set or change it later, run `/plugin`, open foxcrew and choose Configure; then restart Claude Code.

- The key is kept in the system's secure storage, such as the macOS Keychain. It is not written to any settings file.
- One key per Claude Code install: the same key opens your projects in every folder.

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

## Remove

```sh
claude plugin uninstall foxcrew@foxcrew
claude plugin marketplace remove foxcrew
```

Uninstalling deletes the plugin's data folder, including rows that were never sent. To remove the saved key too, clear it in `/plugin` › foxcrew › Configure before uninstalling.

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
- the Claude Code version.

A single `claude -p` run is not counted. Claude Code exits right after the answer, before the hook running in the background has finished. Sessions in a terminal window or in VS Code are counted.

It never sends prompts, answers, tool input or output (seat codes included), file paths or file contents. It reads only the name of a tool call, to see that it is a FoxCrew tool.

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
- the queue of rows not yet accepted;
- the held rows of other sessions;
- `hook.log`: one line per error, with a code and a place and no content.

## Files

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | The plugin and its one option, `key`. |
| `.claude-plugin/marketplace.json` | This repository as a marketplace with one plugin. |
| `.mcp.json` | The FoxCrew MCP server, with the key as a Bearer token. |
| `hooks/hooks.json` | Stop and SubagentStop run the hook in the background; SessionStart checks for Node, and after compaction or resume gives the session its seat code back. |
| `hooks/foxcrew.sh` | The launcher: runs the hook when Node 26 or later is found, else ends quietly. |
| `hook/` | The hook itself (TypeScript run by Node directly, no build step). |
