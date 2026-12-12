# agent-board

Presence awareness for concurrent coding agents: Claude Code, OpenAI Codex and Google
Antigravity, on one shared board per repository.

When you run several agents at once — parallel subagents, git worktrees, or just two
terminals — each one works blind. Subagents get an isolated context window and cannot
see the parent conversation or each other. Two agents refactoring the same module have
no idea the other exists.

`agent-board` gives them a shared answer to one question: **who else is working here,
and on what?**

It is awareness only. Nothing is locked, no edit is ever blocked, and an agent that
ignores the board entirely is unimpeded.

## Install

```
/plugin marketplace add turaym/claude-agent-board
/plugin install agent-board@agent-board
```

Requires Node 18+ on `PATH`. No dependencies to install — the MCP server speaks
JSON-RPC over stdio directly.

## Codex and Antigravity

The same boards work for OpenAI Codex and Google Antigravity. From a clone of this repo:

```
node agent-board/scripts/connect.js --enable-codex-hooks
```

That wires both hosts at user level, so every project they open joins the same per-repo
board as Claude Code:

| Host | MCP server | Hooks |
|---|---|---|
| Codex | `~/.codex/config.toml` (`[mcp_servers.agent-board]`, in a marked block) | `~/.codex/hooks.json`: SessionStart, UserPromptSubmit, PostToolUse on `apply_patch`, SessionEnd |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/hooks.json`: SessionStart, PreInvocation, PostToolUse on `write_file\|edit_file` |

- The entries point at the scripts in the clone you ran it from. Re-run it after moving
  the clone; `--uninstall` takes everything out again, and each file is backed up first.
- `--enable-codex-hooks` turns `[features] hooks = false` back on if it is set, since that
  flag silences every Codex hook. Codex then skips the new hooks until you trust them
  with `/hooks`.
- Restart Antigravity (and start a new Codex session) to load the server.
- Codex and Antigravity run one MCP server per app, not per project, so agents there pass
  `cwd` (their workspace root) to every tool. The server's `instructions` tell them to.
- Antigravity cannot take context from an after-tool hook, so a "someone is working here"
  notice arrives just before its next model call. It has no session-end hook either, so
  its entries leave by expiry (30 minutes).
- Hook labels say which host an agent runs in: `session:` (Claude Code), `codex:`, `agy:`.

## What an agent sees

At the start of a session, and on each prompt while others are active:

```
2 other agent(s) working on this project:
- auth-refactorer | splitting the token parser out of login | now: rewriting validate() | in: src/auth
- test-writer | coverage for the auth module | in: tests/auth
```

And immediately after editing a file someone else is working on:

```
Another agent is working on this same file (src/auth/login.ts):
  - auth-refactorer | splitting the token parser out of login | now: rewriting validate()
Presence info only -- nothing is locked and you are not blocked.
```

## Tools

| Tool | Purpose |
|---|---|
| `board_announce` | Publish your name, scope, current status, and the areas you are working in. Returns who else is already near those areas. |
| `board_read` | Full board: every active agent, its scope and status, plus a tail of the shared activity ledger. `all_projects: true` lists every project's agents. |
| `board_release` | Remove yourself when finished. |

Plus `/board` to print the current state, and an `agent-board` skill documenting the
protocol for orchestrating agents.

## How it works

Three layers, deliberately separated:

- **Store** — one JSON file per agent under `~/.claude/board/<project>/`, so concurrent
  writers never race, plus an append-only `ledger.jsonl` of activity.
- **Interface** — an MCP server exposing the three tools above. This is what agents call
  deliberately.
- **Sensor** — hooks on `Edit`/`Write`/`NotebookEdit` that record what actually happened.
  Presence stays truthful even when an agent forgets to announce.

Two details make it work across worktrees:

**The project key comes from `git rev-parse --git-common-dir`, not the working directory.**
Every worktree of a repo resolves to the same shared git directory, so worktree siblings
land on one board automatically.

**Paths are compared repo-relative.** The same logical file sits at different absolute
paths in two worktrees; matching on the relative path is what lets agents in separate
worktrees see each other on the same file.

## Design notes

**Why not a hard mutex?** An earlier version could deny an edit to a file another agent
had locked. It worked, but locking answers a different question than "who is around" —
and a false lock is far more disruptive than a missed notice. The board reports; you decide.

**Why hooks *and* an MCP server?** MCP tools are pull-only: an agent head-down in an edit
loop has no reason to call one. Hooks fire whether the agent wants them to or not, which
is the only way presence stays accurate. The after-edit notice rides `additionalContext`
because that is the channel reaching the *agent* rather than the user.

**Failure mode is silence.** Every hook exits 0 no matter what. A broken board degrades to
no board, never to a wedged session.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `CLAUDE_BOARD_DISABLE` | unset | Set to `1` to disable all board hooks |
| `CLAUDE_BOARD_DEBUG` | unset | Set to `1` to surface hook errors on stderr |
| `CLAUDE_AGENT_ID` | derived | Explicit agent identity; use to distinguish sibling subagents |
| `CLAUDE_BOARD_PRESENCE_TTL_MS` | 1800000 | How long an agent stays on the board without an update |
| `CLAUDE_BOARD_TOUCH_TTL_MS` | 600000 | How long a single recorded edit counts as presence |
| `AGENT_BOARD_HOST` | unset | Host the MCP server runs under (`claude`, `codex`, `agy`); tags announced agents |
| `AGENT_BOARD_CWD` | server cwd | Default project directory when a tool call passes no `cwd` |
| `AGENT_BOARD_CAPTURE` | unset | Set to `1` (or pass `--capture`) to save each hook's raw input under `~/.claude/board/.capture/` |

State lives in `~/.claude/board/`. Deleting that directory resets everything.

## Known limits

Parallel subagents **inside one session** share a working directory, so they register
through their edits but are weakly distinguished from one another. Cross-session and
cross-worktree presence is exact. Launch agents with distinct `CLAUDE_AGENT_ID` values
to separate siblings precisely.

## Tests

```bash
node agent-board/test/board-test.js
```

Creates a throwaway repo and a real git worktree, then checks presence propagation
across them, notice deduplication, and that no code path can emit a permission denial.

## License

MIT
