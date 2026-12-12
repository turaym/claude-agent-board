---
name: agent-board
description: Coordination protocol for when several Claude agents work on one project at the same time - parallel subagents, git worktrees, or concurrent sessions. Use when dispatching parallel agents, working in a worktree alongside other agents, when a hook reports that a peer is editing nearby, or when you need to know who else is active before making changes.
---

# agent-board

A shared presence board answering one question: **who else is working here, and on what?**

It is awareness only. Nothing is locked, no edit is ever blocked, and an agent that
ignores the board entirely is unimpeded.

## The three tools

| Tool | When |
|---|---|
| `board_announce` | When you start, and whenever your focus moves |
| `board_read` | Before starting work that might overlap someone else's |
| `board_release` | When your task is finished |

### Announcing

```
board_announce({
  agent:  "auth-refactorer",
  scope:  "splitting the token parser out of login",
  status: "reading current implementation",
  areas:  ["src/auth", "src/api/session.ts"]
})
```

`areas` are directories or files, given repo-relative. Announcing returns who else is
already near those areas, so one call both publishes and informs.

Re-announce when you move — a stale `status` is worse than none, because peers act on it.

### Reading

`board_read` returns every active agent with its scope, live status, declared areas,
recently edited files, and a tail of the shared activity ledger. Use it when a hook
tells you a peer is nearby and you want the fuller picture.

## What happens automatically

Hooks record every `Edit`, `Write` and `NotebookEdit` into the board, so presence stays
accurate even when an agent never announces. Announcing adds intent — *what* you are
doing and *why* — which edit records alone cannot convey.

After an edit, if a peer is working on the same file or in the same directory, that fact
is injected into your context. It arrives once per directory per peer, so an edit loop
does not repeat it. It is informational: decide for yourself whether to coordinate,
pick different files, or carry on.

## Guarantees and limits

- Matching is on **repo-relative** paths, so agents in different git worktrees of the
  same repo see each other on the same logical file.
- Presence entries expire after 30 minutes without an update; individual edit records
  after 10. A crashed agent cannot haunt the board.
- Everything fails open. If the board breaks, sessions carry on unaffected.
- **Parallel subagents inside one session share a working directory**, so they appear on
  the board through their edits but are weakly distinguished from each other. Cross-session
  and cross-worktree presence is exact. To separate siblings precisely, launch each with a
  distinct `CLAUDE_AGENT_ID` environment variable.

## Other hosts

Codex and Antigravity sessions share these boards once `scripts/connect.js` has wired them.
Their entries carry `codex:` / `agy:` labels or a `[codex]` / `[agy]` tag. They pass `cwd`
on every call because their board server is not started inside the project. Use
`board_read` with `all_projects: true` when work spans repositories, such as an engine
rebuild that affects every project built on it.

## When orchestrating

Give each dispatched agent a distinct name and tell it to announce with that name. Then
`board_read` at any point shows the whole fleet's live state, and `/board` prints it.
