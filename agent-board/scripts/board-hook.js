#!/usr/bin/env node
'use strict';
/**
 * Agent-board hook dispatcher -- presence tracking, never enforcement.
 *
 *   node board-hook.js post-edit   PostToolUse  Edit|Write|NotebookEdit
 *   node board-hook.js pre-task    PreToolUse   Task
 *   node board-hook.js release     SubagentStop | SessionEnd
 *   node board-hook.js context     SessionStart | UserPromptSubmit
 *
 * Nothing here can block a tool call. Every mode fails open: any internal error
 * exits 0 so a broken board can never wedge a session.
 */
const path = require('path');
const board = require(path.join(__dirname, 'board.js'));
const fs = require('fs');

const DISABLED = process.env.CLAUDE_BOARD_DISABLE === '1';

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}

function emit(obj) { process.stdout.write(JSON.stringify(obj)); }

function addContext(eventName, text) {
  emit({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } });
}

function targetFile(payload) {
  const i = payload.tool_input || {};
  return i.file_path || i.notebook_path || i.path || null;
}

function describe(peer) {
  const bits = [peer.agent];
  if (peer.scope) bits.push(peer.scope);
  if (peer.status) bits.push('now: ' + peer.status);
  return '  - ' + bits.join(' | ');
}

// --- modes ------------------------------------------------------------------

/**
 * Record the edit as presence, then let this agent know if someone else is
 * working in the same place. Announcement rides additionalContext because that
 * is the channel that reaches the *agent* rather than the user, and it fires
 * once per (directory, peer) pair so an edit loop does not repeat itself.
 */
function postEdit(payload, dir, me) {
  const file = targetFile(payload);
  if (!file) return;

  const near = board.peersNear(dir, file, me.id, payload.cwd);
  const claim = board.ensureClaim(dir, me, payload);
  const rel = board.toRel(file, payload.cwd);

  claim.touches = (claim.touches || []).filter(t => t.rel !== rel);
  claim.touches.push({ file: file, rel: rel, at: new Date().toISOString(), tool: payload.tool_name });
  if (claim.touches.length > 50) claim.touches = claim.touches.slice(-50);

  // Dedupe at directory granularity: being told once that someone is working in
  // this part of the tree is the useful signal; per-file repeats are noise.
  const area = rel.includes('/') ? rel.replace(/\/[^/]*$/, '') : '';
  claim.notified = claim.notified || [];
  const peers = near.sameFile.concat(near.sameArea);
  const fresh = peers.filter(p => !claim.notified.includes(area + '|' + p.agentId));
  for (const p of fresh) claim.notified.push(area + '|' + p.agentId);
  if (claim.notified.length > 200) claim.notified = claim.notified.slice(-200);

  board.saveClaim(dir, claim);
  board.appendLedger(dir, {
    event: 'edit', agent: me.label, agentId: me.id,
    tool: payload.tool_name, file: rel,
  });

  if (!fresh.length) return;

  const onFile = fresh.filter(p => near.sameFile.includes(p));
  const inArea = fresh.filter(p => !near.sameFile.includes(p));

  let msg = '<agent-board>\n';
  if (onFile.length) {
    msg += 'Another agent is working on this same file (' + rel + '):\n'
        + onFile.map(describe).join('\n') + '\n';
  }
  if (inArea.length) {
    msg += 'Also working in ' + (area || '(repo root)') + ':\n'
        + inArea.map(describe).join('\n') + '\n';
  }
  msg += 'Presence info only -- nothing is locked and you are not blocked. '
      + 'Use board_read for the full picture.\n</agent-board>';

  addContext('PostToolUse', msg);
}

function preTask(payload, dir, me) {
  const i = payload.tool_input || {};
  board.appendLedger(dir, {
    event: 'dispatch',
    by: me.label,
    subagent: i.subagent_type || 'general-purpose',
    description: i.description || null,
  });
}

function release(payload, dir, me) {
  const claim = board.loadClaim(dir, me.id);
  if (claim) {
    board.appendLedger(dir, {
      event: 'leave', agent: claim.agent, agentId: me.id,
      touched: (claim.touches || []).length,
    });
  }
  board.releaseClaim(dir, me.id);
}

function context(payload, dir, me) {
  const summary = board.summarise(dir, me.id);
  if (!summary) return;
  const event = payload.hook_event_name === 'UserPromptSubmit' ? 'UserPromptSubmit' : 'SessionStart';
  addContext(event,
    '<agent-board>\n' + summary + '\n' +
    'Call board_announce to say where you are working, board_read for detail.\n</agent-board>'
  );
}

const MODES = {
  'post-edit': postEdit,
  'pre-task': preTask,
  'release': release,
  'context': context,
};

// --- entry ------------------------------------------------------------------

function main() {
  if (DISABLED) return;
  const fn = MODES[process.argv[2]];
  if (!fn) return;

  const payload = readPayload();
  fn(payload, board.boardDir(payload.cwd), board.agentIdentity(payload));
}

try { main(); } catch (e) {
  if (process.env.CLAUDE_BOARD_DEBUG === '1') process.stderr.write('board hook error: ' + e.stack + '\n');
}
process.exit(0);
