#!/usr/bin/env node
'use strict';
/**
 * agent-board MCP server -- the typed interface onto the shared presence board.
 *
 * Three tools, no enforcement: agents say where they are working, read where
 * everyone else is, and leave when done. Nothing here can block an edit.
 *
 * Deliberately dependency-free: newline-delimited JSON-RPC over stdio, which is
 * all Claude Code needs. State lives in ~/.claude/board/<project-key>/ so every
 * session and worktree of a repo sees the same board.
 */
const path = require('path');
const crypto = require('crypto');
const board = require(path.join(__dirname, 'board.js'));

const CWD = process.cwd();
const DIR = board.boardDir(CWD);

/** Presence entries are keyed by the self-declared agent name, scoped to cwd. */
function identityFor(name) {
  const clean = String(name || 'agent').trim().replace(/[^a-z0-9._-]/gi, '_').slice(0, 40) || 'agent';
  const scope = crypto.createHash('sha1').update(CWD.toLowerCase() + '|' + clean).digest('hex').slice(0, 8);
  return { id: clean + '-' + scope, label: clean };
}

function claimFor(name) {
  const me = identityFor(name);
  const c = board.ensureClaim(DIR, me, { cwd: CWD });
  c.cwd = CWD;
  return { me: me, claim: c };
}

function renderPeers(peers) {
  return peers.map(c => {
    const bits = ['  - ' + c.agent];
    if (c.scope) bits.push(c.scope);
    if (c.status) bits.push('now: ' + c.status);
    if (c.areas && c.areas.length) bits.push('in: ' + c.areas.map(a => a.rel).join(', '));
    return bits.join(' | ');
  }).join('\n');
}

// --- tools ------------------------------------------------------------------

const TOOLS = [
  {
    name: 'board_read',
    description:
      'See which other agents are currently working on this project, what each one ' +
      'said it is doing, which parts of the tree it is in, and what it has edited ' +
      'recently. Read this before starting work so you know who else is around. ' +
      'Nothing on this board blocks you -- it is awareness only.',
    inputSchema: {
      type: 'object',
      properties: {
        history: { type: 'number', description: 'How many recent activity events to include (default 25).' },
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
        agent: { type: 'string', description: 'Your agent name, e.g. "security-reviewer".' },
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
      properties: { agent: { type: 'string', description: 'Your agent name.' } },
      required: ['agent'],
    },
  },
];

const HANDLERS = {
  board_read(args) {
    const claims = board.allClaims(DIR);
    if (!claims.length) return 'Board is empty -- no other agents are working on this project.';

    const blocks = claims.map(c => {
      const parts = ['## ' + c.agent];
      if (c.scope) parts.push('scope: ' + c.scope);
      if (c.status) parts.push('status: ' + c.status);
      parts.push('cwd: ' + c.cwd);
      if (c.areas && c.areas.length) parts.push('working in: ' + c.areas.map(a => a.rel).join(', '));
      const recent = (c.touches || []).slice(-8).map(t => t.rel || t.file);
      if (recent.length) parts.push('recently edited: ' + recent.join(', '));
      parts.push('updated: ' + c.updatedAt);
      return parts.join('\n  ');
    });

    const history = board.tailLedger(DIR, args.history || 25);
    const hist = history.length
      ? '\n\n# Recent activity\n' + history.map(e =>
          [e.at, e.event, e.agent || e.by || '', e.file || e.subagent || ''].filter(Boolean).join('  ')
        ).join('\n')
      : '';

    return '# Agent board (' + claims.length + ' active)\n\n' + blocks.join('\n\n') + hist;
  },

  board_announce(args) {
    const { me, claim } = claimFor(args.agent);
    if (args.scope) claim.scope = args.scope;
    if (args.status) claim.status = args.status;

    // Stored repo-relative so agents in other worktrees match the same area.
    const areas = (args.areas || []).map(a => ({
      path: path.resolve(CWD, a),
      rel: board.toRel(a, CWD),
    }));
    for (const a of areas) {
      if (!claim.areas.some(x => x.rel === a.rel)) claim.areas.push(a);
    }

    board.saveClaim(DIR, claim);
    board.appendLedger(DIR, {
      event: 'announce', agent: me.label, status: args.status || null, areas: areas.length || undefined,
    });

    // Who else is near what was just announced?
    const seen = new Set();
    const nearby = [];
    for (const a of areas.length ? areas.map(x => x.path) : [CWD]) {
      const near = board.peersNear(DIR, a, me.id, CWD);
      for (const p of near.sameFile.concat(near.sameArea)) {
        if (!seen.has(p.agentId)) { seen.add(p.agentId); nearby.push(p); }
      }
    }

    let out = 'Announced "' + me.label + '" on the board.';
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
    const { me } = claimFor(args.agent);
    board.releaseClaim(DIR, me.id);
    board.appendLedger(DIR, { event: 'leave', agent: me.label });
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
      serverInfo: { name: 'agent-board', version: '2.0.0' },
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
