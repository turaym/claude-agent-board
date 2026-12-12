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

function mcp(cwd, calls, env) {
  return new Promise(resolve => {
    const p = spawn('node', [SERVER], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, env || {}) });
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

function hook(mode, payload, extra) {
  const p = spawnSync('node', [HOOK, mode].concat(extra || []), { input: JSON.stringify(payload), encoding: 'utf8' });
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

  // --- other hosts ----------------------------------------------------------
  // Codex and Antigravity start one MCP server per app, not per project, so the
  // server may sit in an unrelated directory and must honour a `cwd` argument.
  const FOREIGN = path.join(TMP, 'elsewhere');
  fs.mkdirSync(FOREIGN, { recursive: true });
  const textOf = (res, id) => ((res.find(r => r.id === id) || {}).result || { content: [{ text: '' }] }).content[0].text;

  console.log('\n[11] a server started outside the repo reaches it through cwd');
  const f1 = await mcp(FOREIGN, [
    { name: 'board_announce', args: { agent: 'helper', cwd: WT, scope: 'codex side', areas: ['src/auth'] } },
    { name: 'board_read', args: { cwd: MAIN } },
    { name: 'board_read', args: {} },
  ], { AGENT_BOARD_HOST: 'codex' });
  check('announce names the repo board', textOf(f1, 1).includes(board.projectKey(MAIN)), textOf(f1, 1).slice(0, 160));
  check('announce sees the incumbent through cwd', /test-writer/.test(textOf(f1, 1)), textOf(f1, 1).slice(0, 300));
  check('read from the other worktree sees the announcer', /## helper \[codex\]/.test(textOf(f1, 2)), textOf(f1, 2).slice(0, 300));
  check('read without cwd outside a repo warns', /Warning: no `cwd`/.test(textOf(f1, 3)), textOf(f1, 3).slice(0, 200));
  const bad = await mcp(FOREIGN, [{ name: 'board_read', args: { cwd: path.join(TMP, 'missing') } }]);
  check('a cwd that does not exist is an error, not a silent board', /board error: cwd does not exist/.test(textOf(bad, 1)));

  console.log('\n[12] Codex: apply_patch edits record presence for every file in the patch');
  const patch = '*** Begin Patch\n*** Update File: src/auth/login.ts\n@@\n-x\n+z\n' +
    '*** Add File: src/auth/session.ts\n+s\n*** End Patch\n';
  const codex = { hook_event_name: 'PostToolUse', tool_name: 'apply_patch', cwd: WT,
    session_id: 'thr_codex123', transcript_path: '/fake/codex.jsonl', tool_input: { command: patch } };
  const cx = hook('post-edit', codex, ['--host', 'codex']);
  check('codex edit notice names the peer', /test-writer/.test(ctxOf(cx)), JSON.stringify(cx).slice(0, 200));
  check('codex notice uses hookSpecificOutput', (cx.hookSpecificOutput || {}).hookEventName === 'PostToolUse');
  const cxRead = await mcp(MAIN, [{ name: 'board_read', args: {} }]);
  check('codex session is labelled as codex', /## codex:codex123/.test(textOf(cxRead, 1)), textOf(cxRead, 1).slice(0, 400));
  check('both patched files are recorded', /login\.ts/.test(textOf(cxRead, 1)) && /session\.ts/.test(textOf(cxRead, 1)));
  const cxCtx = hook('context', { hook_event_name: 'UserPromptSubmit', cwd: WT, session_id: 'thr_codex123',
    transcript_path: '/fake/codex.jsonl' }, ['--host', 'codex']);
  check('codex prompt hook gets the summary', /test-writer/.test(ctxOf(cxCtx)) && !/codex:codex123/.test(ctxOf(cxCtx)));

  console.log('\n[13] Antigravity: camelCase payloads and injectSteps replies');
  const agyBase = { conversationId: 'agy-conv-0001', workspacePaths: [MAIN], cwd: MAIN,
    transcriptPath: '/fake/agy.jsonl' };
  const stepText = r => (((r.injectSteps || [])[0] || {}).systemMessage || {}).systemMessage || '';
  const s1 = hook('context', Object.assign({ hookEventName: 'SessionStart' }, agyBase), ['--host', 'agy']);
  check('session start injects the summary', /test-writer/.test(stepText(s1)), JSON.stringify(s1).slice(0, 200));
  const s2 = hook('context', Object.assign({ hookEventName: 'PreInvocation', invocationNum: 0 }, agyBase), ['--host', 'agy']);
  check('unchanged board is not re-injected', JSON.stringify(s2) === '{}', JSON.stringify(s2).slice(0, 200));
  const e1 = hook('post-edit', Object.assign({ hookEventName: 'PostToolUse',
    toolCall: { id: 't1', name: 'edit_file', args: { Path: path.join(MAIN, 'src', 'auth', 'token.ts') } } }, agyBase));
  check('after-tool hook answers {} (host detected without --host)', JSON.stringify(e1) === '{}', JSON.stringify(e1));
  const s3 = hook('context', Object.assign({ hookEventName: 'PreInvocation', invocationNum: 1 }, agyBase), ['--host', 'agy']);
  check('queued edit notice arrives on the next model call', /working (on this same file|in src\/auth)/i.test(stepText(s3)), JSON.stringify(s3).slice(0, 300));
  const s4 = hook('context', Object.assign({ hookEventName: 'PreInvocation', invocationNum: 2 }, agyBase), ['--host', 'agy']);
  check('notice is delivered once', JSON.stringify(s4) === '{}', JSON.stringify(s4).slice(0, 200));
  const agyRead = await mcp(MAIN, [{ name: 'board_read', args: {} }]);
  check('agy session is labelled as agy', /## agy:agy-conv/.test(textOf(agyRead, 1)), textOf(agyRead, 1).slice(0, 500));
  const none = hook('context', { hookEventName: 'SessionStart', conversationId: 'agy-nows', workspacePaths: [], cwd: '' }, ['--host', 'agy']);
  check('no workspace means no board and a bare {}', JSON.stringify(none) === '{}');

  console.log('\n[14] cross-project read');
  const all = await mcp(FOREIGN, [{ name: 'board_read', args: { all_projects: true } }]);
  check('all_projects lists this project with its agents',
    textOf(all, 1).includes(board.projectKey(MAIN)) && /helper \[codex\]/.test(textOf(all, 1)), textOf(all, 1).slice(0, 300));

  console.log('\n[15] still nothing can block');
  check('no permissionDecision or decision emitted by any host',
    !allHookOutput.some(o => o.includes('permissionDecision') || o.includes('"decision"')));

  const init = await new Promise(res => {
    const p = spawn('node', [SERVER], { cwd: FOREIGN, stdio: ['pipe', 'pipe', 'pipe'] });
    let b = '';
    p.stdout.on('data', d => { b += d; if (b.includes('\n')) { p.kill(); res(JSON.parse(b.split('\n')[0])); } });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }) + '\n');
  });
  check('initialize carries usage instructions for every host', /pass `cwd`/.test(init.result.instructions || ''));

  try { fs.rmSync(path.join(board.ROOT, board.projectKey(MAIN)), { recursive: true, force: true }); } catch (e) {}
  try { sh('git', ['worktree', 'remove', '--force', WT], MAIN); } catch (e) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
