#!/usr/bin/env node
'use strict';
/**
 * Connect the agent board to Codex and Antigravity, at user level, so their
 * agents share the same per-repo boards as Claude Code in every project.
 *
 *   node connect.js [--codex] [--agy] [--enable-codex-hooks] [--uninstall] [--dry-run]
 *
 * With neither --codex nor --agy, both are wired. Re-running is safe: each
 * file's managed entries are replaced, never duplicated, and every file is
 * backed up (<file>.bak-agent-board-<stamp>) before it is first changed.
 *
 *   Codex        ~/.codex/config.toml   [mcp_servers.agent-board] in a marked block
 *                ~/.codex/hooks.json    SessionStart, UserPromptSubmit, PostToolUse(apply_patch), SessionEnd
 *   Antigravity  ~/.gemini/config/mcp_config.json   mcpServers["agent-board"]
 *                ~/.gemini/config/hooks.json        hook group "agent-board"
 *
 * The entries point at the scripts next to this file, so run it from the copy
 * you want the hosts to use. Codex skips new hooks until you trust them with
 * /hooks; Antigravity and Codex pick up the MCP server on their next start.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ARGS = process.argv.slice(2);
const has = f => ARGS.includes(f);
const DRY = has('--dry-run');
const UNINSTALL = has('--uninstall');
const BOTH = !has('--codex') && !has('--agy');

const HOME = os.homedir();
const fwd = p => p.replace(/\\/g, '/');
const SERVER = fwd(path.join(__dirname, 'board-server.js'));
const HOOK = fwd(path.join(__dirname, 'board-hook.js'));
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const AGY_CONFIG = path.join(HOME, '.gemini', 'config');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

const BEGIN = '# BEGIN AGENT-BOARD (managed by agent-board scripts/connect.js -- re-run it rather than editing)';
const END = '# END AGENT-BOARD';

// `node` from PATH keeps the hook command valid in cmd, PowerShell and bash
// alike; a quoted absolute node.exe path is not a command in PowerShell.
const hookCmd = (mode, host) => 'node "' + HOOK + '" ' + mode + ' --host ' + host;
const isOurs = h => h && typeof h.command === 'string' && h.command.includes('board-hook.js');

const log = msg => console.log((DRY ? '[dry-run] ' : '') + msg);

// --- file helpers -----------------------------------------------------------

function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; } }

function readJSONFile(file, fallback) {
  const raw = readText(file);
  if (raw === null || !raw.trim()) return fallback;
  try { return JSON.parse(raw); } catch (e) {
    // Only the position: some engines quote the offending text, and these files
    // often hold other servers' API keys.
    const at = /position (\d+)/.exec(e.message);
    throw new Error(file + ' is not valid JSON' + (at ? ' (near character ' + at[1] + ')' : '') +
      '; fix it by hand, then re-run.');
  }
}

function writeFile(file, text) {
  if (readText(file) === text) return log('unchanged ' + file);
  if (DRY) return log('would write ' + file);
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-agent-board-' + STAMP);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  log('wrote ' + file);
}

const toJSON = obj => JSON.stringify(obj, null, 2) + '\n';

// --- Codex ------------------------------------------------------------------

function stripBlock(text) {
  const start = text.indexOf('# BEGIN AGENT-BOARD');
  if (start < 0) return text;
  const endAt = text.indexOf(END, start);
  if (endAt < 0) throw new Error('found "# BEGIN AGENT-BOARD" without "' + END + '" in config.toml');
  let after = endAt + END.length;
  while (text[after] === '\r' || text[after] === '\n') after++;
  return (text.slice(0, start).replace(/[\r\n]+$/, '') + '\n' + text.slice(after)).replace(/^\n/, '');
}

// Any table header, [table] or [[array.of.tables]], with an optional comment.
const TOML_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;

/** Indices of `hooks = false` lines that sit directly in the [features] table. */
function featureHooksOffLines(lines) {
  const out = [];
  let section = '';
  lines.forEach((line, i) => {
    const header = line.match(TOML_HEADER);
    if (header) { section = /^\s*\[\[/.test(line) ? '[[' + header[1] + ']]' : header[1]; return; }
    if (section === 'features' && /^\s*(codex_)?hooks\s*=\s*false\b/.test(line)) out.push(i);
  });
  return out;
}

/** Flip `hooks = false` inside [features], the only switch that silences every Codex hook. */
function enableFeatureHooks(text, eol) {
  const lines = text.split(/\r?\n/);
  const hits = featureHooksOffLines(lines);
  for (const i of hits) lines[i] = lines[i].replace(/false/, 'true');
  return { text: lines.join(eol), changed: hits.length > 0 };
}

function featureHooksOff(text) { return featureHooksOffLines(text.split(/\r?\n/)).length > 0; }

function codexConfig() {
  const file = path.join(CODEX_HOME, 'config.toml');
  const original = readText(file);
  if (original === null) {
    if (UNINSTALL) return;
    throw new Error(file + ' not found; start Codex once so it creates its config, then re-run.');
  }
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text = stripBlock(original.replace(/\r\n/g, '\n'));

  const defined = /^\s*\[\s*mcp_servers\s*\.\s*(["']?)agent-board\1\s*[\].]/m.test(text) ||
    /^\s*(["']?)agent-board\1\s*=\s*\{/m.test(text);
  if (!UNINSTALL && defined) {
    throw new Error(file + ' already defines [mcp_servers.agent-board] outside the managed block; remove it first.');
  }
  if (!UNINSTALL) {
    const block = [
      BEGIN,
      '[mcp_servers.agent-board]',
      'command = "node"',
      // A JSON string is a valid TOML basic string, whatever the path holds.
      'args = [' + JSON.stringify(SERVER) + ']',
      '',
      '[mcp_servers.agent-board.env]',
      'AGENT_BOARD_HOST = "codex"',
      // Codex asks before every MCP call, and under approval_policy = "never" an
      // un-approved call is refused outright. These three only write presence
      // files under ~/.claude/board.
      ...['board_read', 'board_announce', 'board_release'].flatMap(t =>
        ['', '[mcp_servers.agent-board.tools.' + t + ']', 'approval_mode = "approve"']),
      END,
    ].join('\n');
    text = text.replace(/\n*$/, '\n\n') + block + '\n';
  }

  let notes = [];
  if (!UNINSTALL && featureHooksOff(text)) {
    if (has('--enable-codex-hooks')) {
      const r = enableFeatureHooks(text, '\n');
      text = r.text;
      if (r.changed) notes.push('set [features] hooks = true (it was false, which disables every Codex hook)');
    } else {
      notes.push('[features] hooks = false: Codex will not run the board hooks. Re-run with --enable-codex-hooks to turn hooks on.');
    }
  }

  text = text.replace(/\n/g, eol);
  if (text !== original) writeFile(file, text); else log('unchanged ' + file);
  notes.forEach(n => log('codex: ' + n));
}

function codexHooks() {
  const file = path.join(CODEX_HOME, 'hooks.json');
  if (UNINSTALL && !fs.existsSync(file)) return;
  const cfg = readJSONFile(file, { hooks: {} });
  cfg.hooks = cfg.hooks || {};

  // Drop our handlers (and any group left empty) before adding the current set.
  for (const event of Object.keys(cfg.hooks)) {
    // Only a group we emptied is dropped; anything else, malformed or not, stays.
    cfg.hooks[event] = (cfg.hooks[event] || []).flatMap(g => {
      if (!g || !Array.isArray(g.hooks) || !g.hooks.some(isOurs)) return [g];
      const kept = g.hooks.filter(h => !isOurs(h));
      return kept.length ? [Object.assign({}, g, { hooks: kept })] : [];
    });
    if (!cfg.hooks[event].length) delete cfg.hooks[event];
  }

  if (!UNINSTALL) {
    const h = (mode, timeout) => ({ type: 'command', command: hookCmd(mode, 'codex'), timeout: timeout || 10 });
    const add = (event, group) => { cfg.hooks[event] = (cfg.hooks[event] || []).concat(group); };
    add('SessionStart', { hooks: [h('context')] });
    add('UserPromptSubmit', { hooks: [h('context')] });
    add('PostToolUse', { matcher: 'apply_patch', hooks: [h('post-edit')] });
    add('SessionEnd', { hooks: [h('release', 3)] });
  }

  const empty = !Object.keys(cfg.hooks).length && Object.keys(cfg).length === 1;
  if (UNINSTALL && empty && fs.existsSync(file)) {
    if (DRY) return log('would remove ' + file);
    fs.renameSync(file, file + '.bak-agent-board-' + STAMP);
    return log('removed ' + file + ' (nothing else was in it; kept as a .bak)');
  }
  writeFile(file, toJSON(cfg));
  if (!UNINSTALL) log('codex: new hooks are skipped until trusted -- open Codex and run /hooks to review and trust them.');
}

// --- Antigravity ------------------------------------------------------------

function agyMcp() {
  const file = path.join(AGY_CONFIG, 'mcp_config.json');
  if (UNINSTALL && !fs.existsSync(file)) return;
  const cfg = readJSONFile(file, { mcpServers: {} });
  cfg.mcpServers = cfg.mcpServers || {};
  if (UNINSTALL) delete cfg.mcpServers['agent-board'];
  else cfg.mcpServers['agent-board'] = { command: 'node', args: [SERVER], env: { AGENT_BOARD_HOST: 'agy' } };
  writeFile(file, toJSON(cfg));
}

function agyHooks() {
  const file = path.join(AGY_CONFIG, 'hooks.json');
  if (UNINSTALL && !fs.existsSync(file)) return;
  const cfg = readJSONFile(file, {});
  delete cfg['agent-board'];
  if (!UNINSTALL) {
    const h = mode => ({ type: 'command', command: hookCmd(mode, 'agy'), timeout: 10 });
    cfg['agent-board'] = {
      SessionStart: [h('context')],
      PreInvocation: [h('context')],
      PostToolUse: [{ matcher: 'write_file|edit_file', hooks: [h('post-edit')] }],
    };
  }
  if (UNINSTALL && !Object.keys(cfg).length && fs.existsSync(file)) {
    if (DRY) return log('would remove ' + file);
    fs.renameSync(file, file + '.bak-agent-board-' + STAMP);
    return log('removed ' + file + ' (nothing else was in it; kept as a .bak)');
  }
  writeFile(file, toJSON(cfg));
}

// --- entry ------------------------------------------------------------------

function main() {
  log((UNINSTALL ? 'disconnecting' : 'connecting') + ' agent-board (' + path.dirname(SERVER) + ')');
  if (BOTH || has('--codex')) { codexConfig(); codexHooks(); }
  if (BOTH || has('--agy')) {
    if (!fs.existsSync(path.join(HOME, '.gemini'))) log('antigravity: ~/.gemini not found, skipping');
    else { agyMcp(); agyHooks(); log('antigravity: restart the app to load the server and hooks.'); }
  }
}

try { main(); } catch (e) {
  console.error('connect.js: ' + e.message);
  process.exit(1);
}
