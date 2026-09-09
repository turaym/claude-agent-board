'use strict';
/* End-to-end: presence is shared across worktrees, and nothing is ever blocked. */
const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = path.join(os.tmpdir(), 'board-e2e-' + Date.now());
const MAIN = path.join(TMP, 'repo');
const WT = path.join(TMP, 'wt');
const SCRIPTS = path.join(__dirname, '..', 'scripts');
const HOOK = path.join(SCRIPTS, 'board-hook.js');
const SERVER = path.join(SCRIPTS, 'board-server.js');
const board = require(path.join(SCRIPTS, 'board.js'));

const sh = (c, a, cwd) => execFileSync(c, a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

let pass = 0, fail = 0;
const allHookOutput = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
}

// --- fixture: a repo and a real worktree of it ------------------------------
fs.mkdirSync(path.join(MAIN, 'src', 'auth'), { recursive: true });
sh('git', ['init', '-q'], MAIN);
sh('git', ['config', 'user.email', 't@t'], MAIN);
sh('git', ['config', 'user.name', 't'], MAIN);
fs.writeFileSync(path.join(MAIN, 'src', 'auth', 'login.ts'), 'x\n');
fs.writeFileSync(path.join(MAIN, 'src', 'auth', 'token.ts'), 'y\n');
sh('git', ['add', '.'], MAIN);
sh('git', ['commit', '-qm', 'init'], MAIN);
sh('git', ['worktree', 'add', '-q', WT], MAIN);

console.log('\n[1] worktree shares the board');
check('main and worktree map to one board key', board.projectKey(MAIN) === board.projectKey(WT));

function mcp(cwd, calls) {
  return new Promise(resolve => {
    const p = spawn('node', [SERVER], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; let buf = '';
    p.stdout.on('data', d => {
      buf += d; let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (line) { try { out.push(JSON.parse(line)); } catch (e) {} }
      }
      if (out.length >= calls.length + 1) { p.stdin.end(); p.kill(); resolve(out); }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    calls.forEach((c, i) => p.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args },
    }) + '\n'));
    setTimeout(() => { try { p.kill(); } catch (e) {} resolve(out); }, 8000);
  });
}

function hook(mode, payload) {
  const p = spawnSync('node', [HOOK, mode], { input: JSON.stringify(payload), encoding: 'utf8' });
  allHookOutput.push(p.stdout || '');
  try { return p.stdout ? JSON.parse(p.stdout) : {}; } catch (e) { return { raw: p.stdout, err: p.stderr }; }
}
const ctxOf = r => (r.hookSpecificOutput || {}).additionalContext || '';

(async () => {
  console.log('\n[2] MCP surface');
  const list = await new Promise(res => {
    const p = spawn('node', [SERVER], { cwd: MAIN, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const out = [];
    p.stdout.on('data', d => {
      buf += d; let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const l = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (l) { try { out.push(JSON.parse(l)); } catch (e) {} }
      }
      if (out.length >= 2) { p.kill(); res(out); }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  });
  const tools = (list.find(r => r.id === 1) || {}).result.tools.map(t => t.name);
  check('exposes exactly board_read/announce/release',
    JSON.stringify(tools) === JSON.stringify(['board_read', 'board_announce', 'board_release']), tools.join(','));

  console.log('\n[3] announce publishes presence');
  const a = await mcp(MAIN, [{ name: 'board_announce', args: {
    agent: 'refactorer', scope: 'auth cleanup', status: 'rewriting token parser', areas: ['src/auth'],
  }}]);
  const aTxt = a.find(r => r.id === 1).result.content[0].text;
  check('announce confirms area', /Working in:.*auth/.test(aTxt), aTxt.slice(0, 120));
  check('announce reports nobody nearby yet', /No other agents/.test(aTxt), aTxt.slice(0, 200));

  // The peer works inside its own worktree -- the same logical files, different
  // absolute paths. Presence must still match.
  const login = path.join(WT, 'src', 'auth', 'login.ts');
  const token = path.join(WT, 'src', 'auth', 'token.ts');
  const peer = { hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: WT, transcript_path: '/fake/peer.jsonl' };

  console.log('\n[4] editing in a declared area tells the editing agent');
  const r1 = hook('post-edit', Object.assign({}, peer, { tool_input: { file_path: login } }));
  check('peer is named', /refactorer/.test(ctxOf(r1)), ctxOf(r1).slice(0, 200));
  check('peer scope is carried', /auth cleanup/.test(ctxOf(r1)));
  check('peer live status is carried', /rewriting token parser/.test(ctxOf(r1)));
  check('framed as presence, not a block', /not blocked/.test(ctxOf(r1)));

  console.log('\n[5] notice is deduped per directory');
  const r2 = hook('post-edit', Object.assign({}, peer, { tool_input: { file_path: token } }));
  check('second edit in same dir stays quiet', ctxOf(r2) === '', ctxOf(r2).slice(0, 120));

  console.log('\n[6] presence is mutual');
  const back = await mcp(MAIN, [{ name: 'board_read', args: {} }]);
  const bTxt = back.find(r => r.id === 1).result.content[0].text;
  check('refactorer sees the peer edits', /login\.ts/.test(bTxt), bTxt.slice(0, 300));

  console.log('\n[7] announcing into an occupied area reports who is there');
  const c = await mcp(WT, [{ name: 'board_announce', args: {
    agent: 'test-writer', scope: 'auth tests', areas: ['src/auth'],
  }}]);
  const cTxt = c.find(r => r.id === 1).result.content[0].text;
  check('announce surfaces the incumbent', /refactorer/.test(cTxt), cTxt.slice(0, 250));

  console.log('\n[8] prompt-time presence injection');
  const ctx = hook('context', { hook_event_name: 'UserPromptSubmit', cwd: WT, transcript_path: '/fake/third.jsonl' });
  check('summary lists active agents', /refactorer/.test(ctxOf(ctx)), ctxOf(ctx).slice(0, 200));

  console.log('\n[9] nothing anywhere can block a tool call');
  check('no permissionDecision emitted by any hook',
    !allHookOutput.some(o => o.includes('permissionDecision')));
  check('no deny path left in hook source',
    !fs.readFileSync(HOOK, 'utf8').includes('permissionDecision'));

  console.log('\n[10] release removes presence');
  await mcp(MAIN, [{ name: 'board_release', args: { agent: 'refactorer' } }]);
  const after = await mcp(WT, [{ name: 'board_read', args: {} }]);
  const afterTxt = after.find(r => r.id === 1).result.content[0].text;
  check('refactorer gone from board', !/## refactorer/.test(afterTxt), afterTxt.slice(0, 200));

  try { fs.rmSync(path.join(board.ROOT, board.projectKey(MAIN)), { recursive: true, force: true }); } catch (e) {}
  try { sh('git', ['worktree', 'remove', '--force', WT], MAIN); } catch (e) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
