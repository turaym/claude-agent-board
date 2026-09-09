---
description: Show which agents are currently working on this project, and where
allowed-tools: mcp__agent-board__board_read
---

Call the `board_read` tool, then present what came back as a short report for the user:

- One line per active agent: its name, its declared scope, what it said it is doing now,
  and which areas of the tree it is in.
- Call out explicitly if two or more agents are working in the same directory, since that
  is the case most likely to produce conflicting edits.
- If the board is empty, say so in one line. Do not pad it out.

Keep it brief — this is a status glance, not an analysis. Do not offer to change anything
unless the user asks.
