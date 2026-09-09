'use strict';
/**
 * Shared agent board: presence state for concurrent Claude agents.
 *
 * The board answers one question -- "who else is working here, and on what?"
 * It never blocks anything. Agents announce an area they are working in; hooks
 * record what was actually edited, so presence stays truthful even when an
 * agent forgets to announce.
 *
 * Layout:  ~/.claude/board/<project-key>/
 *            claims/<agentId>.json   one file per agent (no write races)
 *            ledger.jsonl            append-only activity log
 *
 * The project key is derived from git's *common* dir, so every worktree of a
 * repo shares one board. Falls back to cwd for non-git trees.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(os.homedir(), '.claude', 'board');
const KEYCACHE = path.join(ROOT, '.keycache.json');
const ROOTCACHE = path.join(ROOT, '.rootcache.json');

// How long an agent stays on the board without an update, and how long a single
// recorded edit still counts as "working here".
const PRESENCE_TTL_MS = Number(process.env.CLAUDE_BOARD_PRESENCE_TTL_MS || 30 * 60 * 1000);
const TOUCH_TTL_MS = Number(process.env.CLAUDE_BOARD_TOUCH_TTL_MS || 10 * 60 * 1000);

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJSONAtomic(file, obj) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function gitCommonRoot(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) return out.replace(/[\\/]+\.git[\\/]*$/i, '');
  } catch (e) { /* not a repo, or no git on PATH */ }
  return null;
}

/** Stable board key for a working directory; memoised to keep hooks fast. */
function projectKey(cwd) {
  const base = path.resolve(cwd || process.cwd());
  const cache = readJSON(KEYCACHE, {});
  if (cache[base]) return cache[base];

  const root = gitCommonRoot(base) || base;
  const norm = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const name = (norm.split('/').filter(Boolean).pop() || 'root').replace(/[^a-z0-9._-]/gi, '_');
  const key = name + '-' + crypto.createHash('sha1').update(norm).digest('hex').slice(0, 8);

  try {
    fs.mkdirSync(ROOT, { recursive: true });
    cache[base] = key;
    writeJSONAtomic(KEYCACHE, cache);
  } catch (e) { /* cache is an optimisation only */ }
  return key;
}

function boardDir(cwd) {
  const dir = path.join(ROOT, projectKey(cwd));
  fs.mkdirSync(path.join(dir, 'claims'), { recursive: true });
  return dir;
}

/**
 * Identify the calling agent. Subagents share the parent's session_id, so
 * transcript_path is preferred as the discriminator; an explicit
 * CLAUDE_AGENT_ID always wins.
 */
function agentIdentity(payload) {
  payload = payload || {};
  const explicit = process.env.CLAUDE_AGENT_ID;
  if (explicit) return { id: explicit.replace(/[^a-z0-9._-]/gi, '_'), label: explicit };

  const seed = payload.transcript_path || payload.session_id || String(process.ppid);
  const id = crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 12);
  const label = payload.session_id
    ? 'session:' + String(payload.session_id).slice(0, 8)
    : 'agent:' + id;
  return { id: id, label: label };
}

function normPath(p, cwd) {
  if (!p) return null;
  try { return path.resolve(cwd || process.cwd(), p).replace(/\\/g, '/').toLowerCase(); }
  catch (e) { return String(p).replace(/\\/g, '/').toLowerCase(); }
}

/** Top of the working tree containing `cwd` -- per-worktree, unlike the board key. */
function worktreeRoot(cwd) {
  const base = path.resolve(cwd || process.cwd());
  const cache = readJSON(ROOTCACHE, {});
  if (cache[base]) return cache[base];

  let root = base;
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'],
      { cwd: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) root = out;
  } catch (e) { /* not a repo */ }

  try {
    fs.mkdirSync(ROOT, { recursive: true });
    cache[base] = root;
    writeJSONAtomic(ROOTCACHE, cache);
  } catch (e) { /* cache is an optimisation only */ }
  return root;
}

/**
 * Repo-relative, normalised form of a path -- the key everything is compared by.
 *
 * Two worktrees of one repo hold the same logical file at different absolute
 * paths, so presence has to be matched on the relative path or agents in
 * separate worktrees never see each other.
 */
function toRel(p, cwd) {
  if (!p) return null;
  const abs = path.resolve(cwd || process.cwd(), p);
  const root = worktreeRoot(cwd);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return normPath(abs);
  return rel.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function claimPath(dir, agentId) { return path.join(dir, 'claims', agentId + '.json'); }

function loadClaim(dir, agentId) { return readJSON(claimPath(dir, agentId), null); }

/** Every agent currently on the board, with stale entries pruned from disk. */
function allClaims(dir) {
  const cdir = path.join(dir, 'claims');
  let files = [];
  try { files = fs.readdirSync(cdir).filter(f => f.endsWith('.json')); } catch (e) { return []; }

  const now = Date.now();
  const live = [];
  for (const f of files) {
    const full = path.join(cdir, f);
    const c = readJSON(full, null);
    if (!c) continue;
    const age = now - new Date(c.updatedAt || c.startedAt || 0).getTime();
    if (age > PRESENCE_TTL_MS) { try { fs.unlinkSync(full); } catch (e) {} continue; }
    c.areas = c.areas || [];
    c.touches = (c.touches || []).filter(t => now - new Date(t.at).getTime() < TOUCH_TTL_MS);
    live.push(c);
  }
  return live;
}

function saveClaim(dir, claim) {
  claim.updatedAt = new Date().toISOString();
  writeJSONAtomic(claimPath(dir, claim.agentId), claim);
  return claim;
}

function ensureClaim(dir, identity, payload) {
  payload = payload || {};
  return loadClaim(dir, identity.id) || {
    agentId: identity.id,
    agent: identity.label,
    session: payload.session_id || null,
    cwd: payload.cwd || process.cwd(),
    scope: null,
    status: null,
    areas: [],
    touches: [],
    notified: [],
    pid: process.ppid,
    startedAt: new Date().toISOString(),
  };
}

function releaseClaim(dir, agentId) {
  try { fs.unlinkSync(claimPath(dir, agentId)); return true; } catch (e) { return false; }
}

function appendLedger(dir, event) {
  try {
    const row = Object.assign({ at: new Date().toISOString() }, event);
    fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(row) + '\n');
  } catch (e) { /* ledger is best-effort */ }
}

function tailLedger(dir, n) {
  n = n || 40;
  try {
    const raw = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').slice(-n)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
      .filter(Boolean);
  } catch (e) { return []; }
}

/** True when repo-relative `rel` sits inside repo-relative `area`. */
function within(rel, area) {
  if (!rel || !area) return false;
  const a = area.replace(/\/+$/, '');
  return rel === a || rel.startsWith(a + '/');
}

function parentOf(rel) {
  return rel && rel.includes('/') ? rel.replace(/\/[^/]*$/, '') : '';
}

/**
 * Who else is present around `file`? Returns peers split by proximity:
 *   sameFile -- another agent edited or declared this exact path
 *   sameArea -- another agent is working in the same directory or declared area
 *
 * Matching is on repo-relative paths, so an agent in another worktree counts as
 * present on the same file. Never includes the caller.
 */
function peersNear(dir, file, selfId, cwd) {
  const rel = toRel(file, cwd);
  const out = { sameFile: [], sameArea: [] };
  if (!rel) return out;
  const parent = parentOf(rel);

  for (const c of allClaims(dir)) {
    if (c.agentId === selfId) continue;

    const exact = (c.touches || []).some(t => t.rel === rel)
      || (c.areas || []).some(a => a.rel === rel);
    if (exact) { out.sameFile.push(c); continue; }

    const near = (c.areas || []).some(a => within(rel, a.rel))
      || (c.touches || []).some(t => t.rel && parentOf(t.rel) === parent);
    if (near) out.sameArea.push(c);
  }
  return out;
}

/** One-line-per-agent presence summary, or null when nobody else is around. */
function summarise(dir, selfId) {
  const others = allClaims(dir).filter(c => c.agentId !== selfId);
  if (!others.length) return null;

  const lines = others.map(c => {
    const bits = ['- ' + c.agent];
    if (c.scope) bits.push(c.scope);
    if (c.status) bits.push('now: ' + c.status);
    if (c.areas && c.areas.length) bits.push('in: ' + c.areas.map(a => a.rel).join(', '));
    const recent = (c.touches || []).slice(-3).map(t => t.rel || path.basename(t.file));
    if (recent.length) bits.push('edited: ' + recent.join(', '));
    return bits.join(' | ');
  });
  return others.length + ' other agent(s) working on this project:\n' + lines.join('\n');
}

module.exports = {
  ROOT, PRESENCE_TTL_MS, TOUCH_TTL_MS,
  boardDir, projectKey, agentIdentity, normPath, within, toRel, worktreeRoot,
  loadClaim, allClaims, saveClaim, ensureClaim, releaseClaim,
  appendLedger, tailLedger, peersNear, summarise,
};
