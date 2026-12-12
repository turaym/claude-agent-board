#!/usr/bin/env node
'use strict';
/**
 * agent-board MCP server -- the typed interface onto the shared presence board.
 *
 * Three tools, no enforcement: agents say where they are working, read where
 * everyone else is, and leave when done. Nothing here can block an edit.
 *
 * Deliberately dependency-free: newline-delimited JSON-RPC over stdio. Claude
 * Code, Codex and Antigravity all speak it. State lives in
 * ~/.claude/board/<project-key>/ so every session, worktree and host working on
 * a repo sees the same board.
 *
 * The board is resolved per call. Claude Code starts this server in the
 * project, but Codex and Antigravity are long-lived apps serving many
 * workspaces, so their copy may start anywhere: agents there pass `cwd`.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const board = require(path.join(__dirname, 'board.js'));

const VERSION = '1.1.0';
const HOST = (process.env.AGENT_BOARD_HOST || '').toLowerCase() || null;
const DEFAULT_CWD = process.env.AGENT_BOARD_CWD || process.cwd();

const INSTRUCTIONS = [
  'agent-board: a shared presence board for every coding agent on this machine',
  '(Claude Code, Codex, Antigravity). It answers "who else is working in this repo, and on what?".',
  'Awareness only: nothing is locked and no edit is ever blocked.',
  '',
  '- At the start of a task call board_read, then board_announce with: a name that says which',
  '  tool you are (e.g. "Codex-Prone", "Agy-UIPass", "Claude-Build"), a one-line scope, your',
  '  current status, and the repo-relative areas you will touch.',
  '- Re-announce when your focus moves; peers act on your status. board_release when done.',
  '- Always pass `cwd` = the absolute path of your workspace or repository root unless you are',
  '  Claude Code. Without it you may land on another project\'s board.',
  '- board_read with all_projects=true lists agents in every project, for work that spans',
  '  repositories (an engine and a game, a library and its app).',
  '- If the board shows someone in your area, coordinate or pick other files. If a peer has',
  '  posted a machine-wide request (e.g. "close your editors"), honour it.',
].join('\n');

/** Directory a call is about: its `cwd` argument, else where this server started. */
function resolveCwd(args) {
  const given = args && typeof args.cwd === 'string' ? args.cwd.trim() : '';
  if (!given) return { cwd: DEFAULT_CWD, given: false };
  const abs = path.resolve(given);
  let ok = false;
  try { ok = fs.statSync(abs).isDirectory(); } catch (e) {}
  if (!ok) throw new Error('cwd does not exist or is not a directory: ' + given);
  return { cwd: abs, given: true };
}

/** Where this call landed, plus a warning when the server had to guess. */
function boardHeader(ctx) {
  const key = board.projectKey(ctx.cwd);
  const root = board.gitCommonRoot(ctx.cwd);
  let line = 'Board: ' + key + ' (' + (root || ctx.cwd) + ')';
  // Claude Code starts this server in the project, so its directory is right.
  // Under Codex or Antigravity it is wherever the app started -- possibly inside
  // some unrelated repo (a home directory under git, say) -- so say so.
  const guessing = HOST && HOST !== 'claude';
  if (!ctx.given && (!root || guessing)) {
    line += '\nWarning: no `cwd` was passed, so this used the board server\'s own directory (' +
      ctx.cwd + '). Pass cwd = your workspace root to reach your project\'s board.';
  }
  return line;
}

/** Presence entries are keyed by the self-declared agent name, scoped to cwd. */
function identityFor(name, cwd) {
  const clean = String(name || 'agent').trim().replace(/[^a-z0-9._-]/gi, '_').slice(0, 40) || 'agent';
  const scope = crypto.createHash('sha1').update(cwd.toLowerCase() + '|' + clean).digest('hex').slice(0, 8);
  return { id: clean + '-' + scope, label: clean };
}

function claimFor(name, dir, cwd) {
  const me = identityFor(name, cwd);
  const c = board.ensureClaim(dir, me, { cwd: cwd }, HOST);
  c.cwd = cwd;
  return { me: me, claim: c };
}

function renderPeers(peers) {
  return peers.map(c => {
    const bits = ['  - ' + board.who(c)];
    if (c.scope) bits.push(c.scope);
    if (c.status) bits.push('now: ' + c.status);
    if (c.areas && c.areas.length) bits.push('in: ' + c.areas.map(a => a.rel).join(', '));
    return bits.join(' | ');
  }).join('\n');
}

// --- tools ------------------------------------------------------------------

const CWD_PROP = {
  type: 'string',
  description: 'Absolute path of the workspace or repository you are working in. Claude Code may ' +
    'omit it; Codex and Antigravity should always pass it, or the call may reach another ' +
    'project\'s board.',
};

const TOOLS = [
  {
    name: 'board_read',
    description:
      'See which other agents (Claude Code, Codex, Antigravity) are currently working on this ' +
      'project, what each one said it is doing, which parts of the tree it is in, and what it ' +
      'has edited recently. Read this before starting work so you know who else is around. ' +
      'Nothing on this board blocks you -- it is awareness only.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: CWD_PROP,
        history: { type: 'number', description: 'How many recent activity events to include (default 25).' },
        all_projects: {
          type: 'boolean',
          description: 'List the active agents of every project on this machine instead of just this one.',
        },
      },
    },
  },
  {
    name: 'board_announce',
    description:
      'Tell the other agents where you are working. Call this when you start, and ' +
      'again whenever your focus moves. Returns who else is currently near the areas ' +
      'you named, so a single call both publishes and informs.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Your agent name, saying which tool you are, e.g. "Codex-Prone" or "Agy-UIPass".',
        },
        cwd: CWD_PROP,
        scope: { type: 'string', description: 'One line on what you are responsible for.' },
        status: { type: 'string', description: 'What you are doing right now.' },
        areas: {
          type: 'array', items: { type: 'string' },
          description: 'Directories or files you are working in, e.g. ["src/auth", "src/api/login.ts"].',
        },
      },
      required: ['agent'],
    },
  },
  {
    name: 'board_release',
    description:
      'Remove yourself from the board when your task is finished, so other agents ' +
      'stop seeing you as active. Entries also expire on their own after 30 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Your agent name, as announced.' },
        cwd: CWD_PROP,
      },
      required: ['agent'],
    },
  },
];

function readAllProjects() {
  const boards = board.allBoards();
  if (!boards.length) return 'No agents are active in any project on this machine.';
  const blocks = boards.map(b => {
    const where = (b.claims.find(c => c.cwd) || {}).cwd || '';
    const lines = b.claims.map(c => {
      const bits = ['  - ' + board.who(c)];
      if (c.scope) bits.push(c.scope);
      if (c.status) bits.push('now: ' + c.status);
      if (c.areas && c.areas.length) bits.push('in: ' + c.areas.map(a => a.rel).join(', '));
      return bits.join(' | ');
    });
    return '## ' + b.key + (where ? '  (' + where + ')' : '') + '\n' + lines.join('\n');
  });
  const total = boards.reduce((n, b) => n + b.claims.length, 0);
  return '# Agent boards: ' + total + ' active in ' + boards.length + ' project(s)\n\n' + blocks.join('\n\n');
}

const HANDLERS = {
  board_read(args) {
    if (args.all_projects) return readAllProjects();

    const ctx = resolveCwd(args);
    const dir = board.boardDir(ctx.cwd);
    const header = boardHeader(ctx);
    const claims = board.allClaims(dir);
    if (!claims.length) return header + '\n\nBoard is empty -- no other agents are working on this project.';

    const blocks = claims.map(c => {
      const parts = ['## ' + board.who(c)];
      if (c.scope) parts.push('scope: ' + c.scope);
      if (c.status) parts.push('status: ' + c.status);
      parts.push('cwd: ' + c.cwd);
      if (c.areas && c.areas.length) parts.push('working in: ' + c.areas.map(a => a.rel).join(', '));
      const recent = (c.touches || []).slice(-8).map(t => t.rel || t.file);
      if (recent.length) parts.push('recently edited: ' + recent.join(', '));
      parts.push('updated: ' + c.updatedAt);
      return parts.join('\n  ');
    });

    const history = board.tailLedger(dir, args.history || 25);
    const hist = history.length
      ? '\n\n# Recent activity\n' + history.map(e =>
          [e.at, e.event, e.agent || e.by || '', e.file || e.subagent || ''].filter(Boolean).join('  ')
        ).join('\n')
      : '';

    return header + '\n\n# Agent board (' + claims.length + ' active)\n\n' + blocks.join('\n\n') + hist;
  },

  board_announce(args) {
    const ctx = resolveCwd(args);
    const dir = board.boardDir(ctx.cwd);
    const { me, claim } = claimFor(args.agent, dir, ctx.cwd);
    if (args.scope) claim.scope = args.scope;
    if (args.status) claim.status = args.status;

    // Stored repo-relative so agents in other worktrees match the same area.
    const areas = (args.areas || []).map(a => ({
      path: path.resolve(ctx.cwd, a),
      rel: board.toRel(a, ctx.cwd),
    }));
    for (const a of areas) {
      if (!claim.areas.some(x => x.rel === a.rel)) claim.areas.push(a);
    }

    board.saveClaim(dir, claim);
    board.appendLedger(dir, {
      event: 'announce', agent: me.label, host: HOST || undefined,
      status: args.status || null, areas: areas.length || undefined,
    });

    // Who else is near what was just announced?
    const seen = new Set();
    const nearby = [];
    for (const a of areas.length ? areas.map(x => x.path) : [ctx.cwd]) {
      const near = board.peersNear(dir, a, me.id, ctx.cwd);
      for (const p of near.sameFile.concat(near.sameArea)) {
        if (!seen.has(p.agentId)) { seen.add(p.agentId); nearby.push(p); }
      }
    }

    let out = boardHeader(ctx) + '\nAnnounced "' + me.label + '" on the board.';
    if (claim.scope) out += '\nScope: ' + claim.scope;
    if (claim.status) out += '\nStatus: ' + claim.status;
    if (claim.areas.length) out += '\nWorking in: ' + claim.areas.map(a => a.rel).join(', ');

    out += nearby.length
      ? '\n\nOther agents near your areas:\n' + renderPeers(nearby) +
        '\nNothing is locked -- coordinate with them if your changes might collide.'
      : '\n\nNo other agents are working near those areas right now.';
    return out;
  },

  board_release(args) {
    const ctx = resolveCwd(args);
    const dir = board.boardDir(ctx.cwd);
    const { me } = claimFor(args.agent, dir, ctx.cwd);
    board.releaseClaim(dir, me.id);
    board.appendLedger(dir, { event: 'leave', agent: me.label, host: HOST || undefined });
    return 'Removed "' + me.label + '" from the board.';
  },
};

// --- JSON-RPC plumbing ------------------------------------------------------

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id: id, result: result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }); }

function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-board', version: VERSION },
      instructions: INSTRUCTIONS,
    });
  }
  if (method === 'tools/list') return reply(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = params && params.name;
    const fn = HANDLERS[name];
    if (!fn) return fail(id, -32602, 'Unknown tool: ' + name);
    try {
      return reply(id, { content: [{ type: 'text', text: String(fn((params && params.arguments) || {})) }] });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: 'board error: ' + e.message }], isError: true });
    }
  }

  if (method === 'ping') return reply(id, {});
  if (id !== undefined && id !== null) fail(id, -32601, 'Method not found: ' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (e) { /* ignore malformed frame */ }
  }
});
process.stdin.on('end', () => process.exit(0));
