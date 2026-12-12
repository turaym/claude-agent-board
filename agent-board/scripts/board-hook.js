#!/usr/bin/env node
'use strict';
/**
 * Agent-board hook dispatcher -- presence tracking, never enforcement.
 *
 *   node board-hook.js <mode> [--host claude|codex|agy] [--capture]
 *
 *   post-edit   after a file edit      Claude Edit|Write|NotebookEdit, Codex apply_patch,
 *                                      Antigravity write_file|edit_file
 *   pre-task    before a subagent      Claude Task
 *   release     session or agent end   Claude SubagentStop|SessionEnd, Codex SessionEnd
 *   context     presence summary       SessionStart, UserPromptSubmit, Antigravity PreInvocation
 *
 * Each host sends its own payload shape and expects its own reply shape, so the
 * input is normalised into one Claude-style shape on the way in and rendered
 * back into the host's format on the way out. `--host` names the host; without
 * it Antigravity is recognised by its camelCase fields and anything else is
 * treated as Claude Code (whose format Codex shares).
 *
 * Nothing here can block a tool call. Every mode fails open: any internal error
 * exits 0 so a broken board can never wedge a session.
 */
const path = require('path');
const fs = require('fs');
const board = require(path.join(__dirname, 'board.js'));

const DISABLED = process.env.CLAUDE_BOARD_DISABLE === '1';
const HOSTS = ['claude', 'codex', 'agy'];

function readRaw() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}

function parseArgs(argv) {
  const at = argv.indexOf('--host');
  return {
    mode: argv[2],
    host: at > 0 ? String(argv[at + 1] || '').toLowerCase() : null,
    capture: argv.includes('--capture') || process.env.AGENT_BOARD_CAPTURE === '1',
  };
}

function detectHost(flag, raw) {
  if (HOSTS.includes(flag)) return flag;
  if (raw.conversationId || raw.hookEventName) return 'agy';
  return 'claude';
}

/** Map a host's hook input onto the Claude-style fields the board works with. */
function normalise(raw, host) {
  if (host !== 'agy') return Object.assign({}, raw);
  const call = raw.toolCall || {};
  const workspaces = Array.isArray(raw.workspacePaths) ? raw.workspacePaths : [];
  return {
    session_id: raw.conversationId || null,
    transcript_path: raw.transcriptPath || null,
    cwd: raw.cwd || workspaces[0] || null,
    hook_event_name: raw.hookEventName || null,
    tool_name: call.name || null,
    tool_input: call.args || {},
  };
}

/** File paths named in a Codex apply_patch body (several per patch is normal). */
function patchFiles(text) {
  const out = [];
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm;
  let m;
  while ((m = re.exec(text))) out.push(m[1].trim());
  return out;
}

function targetFiles(payload) {
  const i = payload.tool_input || {};
  const files = [];
  const direct = i.file_path || i.notebook_path || i.path || i.Path || i.TargetFile;
  if (typeof direct === 'string' && direct) files.push(direct);

  const body = [i.command, i.input, i.patch]
    .map(v => (Array.isArray(v) ? v.join('\n') : v))
    .find(v => typeof v === 'string' && /^\*\*\* (Begin Patch|Add File|Update File|Delete File)/m.test(v));
  if (body) files.push.apply(files, patchFiles(body));

  return Array.from(new Set(files));
}

function describe(peer) {
  const bits = [board.who(peer)];
  if (peer.scope) bits.push(peer.scope);
  if (peer.status) bits.push('now: ' + peer.status);
  return '  - ' + bits.join(' | ');
}

function frame(text) {
  return '<agent-board>\n' + text + '\n' +
    'Call board_announce to say where you are working, board_read for detail.\n</agent-board>';
}

// --- modes: each returns { event, text } to show the agent, or null ---------

/**
 * Record the edit as presence, then let this agent know if someone else is
 * working in the same place. The notice fires once per (directory, peer) pair
 * so an edit loop does not repeat itself. Antigravity cannot take context from
 * an after-tool hook, so there the notice waits in the claim until the next
 * PreInvocation hook delivers it.
 */
function postEdit(payload, dir, me, host) {
  const files = targetFiles(payload);
  if (!files.length) return null;

  const claim = board.ensureClaim(dir, me, payload, host);
  claim.touches = claim.touches || [];
  claim.notified = claim.notified || [];
  const blocks = [];

  for (const file of files) {
    const near = board.peersNear(dir, file, me.id, payload.cwd);
    const rel = board.toRel(file, payload.cwd);

    claim.touches = claim.touches.filter(t => t.rel !== rel);
    claim.touches.push({ file: file, rel: rel, at: new Date().toISOString(), tool: payload.tool_name });

    // Dedupe at directory granularity: being told once that someone is working
    // in this part of the tree is the useful signal; per-file repeats are noise.
    const area = rel.includes('/') ? rel.replace(/\/[^/]*$/, '') : '';
    const peers = near.sameFile.concat(near.sameArea);
    const fresh = peers.filter(p => !claim.notified.includes(area + '|' + p.agentId));
    for (const p of fresh) claim.notified.push(area + '|' + p.agentId);

    board.appendLedger(dir, {
      event: 'edit', agent: me.label, agentId: me.id, host: host,
      tool: payload.tool_name, file: rel,
    });

    const onFile = fresh.filter(p => near.sameFile.includes(p));
    const inArea = fresh.filter(p => !near.sameFile.includes(p));
    if (onFile.length) {
      blocks.push('Another agent is working on this same file (' + rel + '):\n'
        + onFile.map(describe).join('\n') + '\n');
    }
    if (inArea.length) {
      blocks.push('Also working in ' + (area || '(repo root)') + ':\n'
        + inArea.map(describe).join('\n') + '\n');
    }
  }

  if (claim.touches.length > 50) claim.touches = claim.touches.slice(-50);
  if (claim.notified.length > 200) claim.notified = claim.notified.slice(-200);

  const msg = blocks.length
    ? '<agent-board>\n' + blocks.join('') + 'Presence info only -- nothing is locked and you are not blocked. '
      + 'Use board_read for the full picture.\n</agent-board>'
    : null;

  if (msg && host === 'agy') {
    claim.pending = (claim.pending || []).concat(msg).slice(-10);
    board.saveClaim(dir, claim);
    return null;
  }
  board.saveClaim(dir, claim);
  return msg ? { event: 'PostToolUse', text: msg } : null;
}

function preTask(payload, dir, me, host) {
  const i = payload.tool_input || {};
  board.appendLedger(dir, {
    event: 'dispatch',
    by: me.label,
    host: host,
    subagent: i.subagent_type || 'general-purpose',
    description: i.description || null,
  });
  return null;
}

function release(payload, dir, me, host) {
  const claim = board.loadClaim(dir, me.id);
  if (claim) {
    board.appendLedger(dir, {
      event: 'leave', agent: claim.agent, agentId: me.id, host: host,
      touched: (claim.touches || []).length,
    });
  }
  board.releaseClaim(dir, me.id);
  return null;
}

/**
 * Claude and Codex get the summary on every prompt. Antigravity keeps each
 * injected message in the transcript and calls PreInvocation before every model
 * call, so there the summary is sent at session start and afterwards only when
 * the set of other agents changes, together with any queued edit notices.
 */
function context(payload, dir, me, host) {
  const summary = board.summarise(dir, me.id);
  if (host !== 'agy') {
    if (!summary) return null;
    const event = payload.hook_event_name === 'UserPromptSubmit' ? 'UserPromptSubmit' : 'SessionStart';
    return { event: event, text: frame(summary) };
  }

  const claim = board.loadClaim(dir, me.id);
  const pending = (claim && claim.pending) || [];
  const digest = board.presenceDigest(dir, me.id);
  const seen = board.loadSeen(dir, me.id);
  const isStart = payload.hook_event_name === 'SessionStart';
  const changed = isStart || digest !== seen.digest;

  const parts = [];
  if (summary && changed) parts.push(frame(summary));
  parts.push.apply(parts, pending);

  if (changed) board.saveSeen(dir, me.id, { digest: digest });
  if (pending.length) { claim.pending = []; board.saveClaim(dir, claim); }
  return parts.length ? { event: payload.hook_event_name, text: parts.join('\n') } : null;
}

const MODES = {
  'post-edit': postEdit,
  'pre-task': preTask,
  'release': release,
  'context': context,
};

// --- output -----------------------------------------------------------------

function render(host, result) {
  if (host === 'agy') {
    // Antigravity wants JSON on stdout from every hook; {} means "nothing to add".
    return JSON.stringify(result
      ? { injectSteps: [{ systemMessage: { systemMessage: result.text } }] }
      : {});
  }
  if (!result) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: result.event, additionalContext: result.text },
  });
}

function capture(host, mode, raw) {
  try {
    const dir = path.join(board.ROOT, '.capture');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, host + '-' + mode + '.json'), JSON.stringify(raw, null, 2));
  } catch (e) { /* diagnostics only */ }
}

// --- entry ------------------------------------------------------------------

function main(args) {
  const raw = readRaw();
  const host = detectHost(args.host, raw);
  let result = null;
  try {
    const fn = MODES[args.mode];
    if (args.capture) capture(host, args.mode || 'none', raw);
    if (fn && !DISABLED) {
      const payload = normalise(raw, host);
      // A hook with no workspace (an Antigravity chat with no folder open) has
      // no project to report on; guessing from the hook's own cwd would put the
      // agent on the wrong board.
      if (payload.cwd || host !== 'agy') {
        result = fn(payload, board.boardDir(payload.cwd), board.agentIdentity(payload, host), host);
      }
    }
  } catch (e) {
    if (process.env.CLAUDE_BOARD_DEBUG === '1') process.stderr.write('board hook error: ' + e.stack + '\n');
  }
  const out = render(host, result);
  if (out) process.stdout.write(out);
}

try { main(parseArgs(process.argv)); } catch (e) {
  if (process.env.CLAUDE_BOARD_DEBUG === '1') process.stderr.write('board hook error: ' + e.stack + '\n');
}
// exitCode rather than exit(): a pipe write can still be in flight on Windows.
process.exitCode = 0;
