import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionPool, loadSessionMode } from '../sessions.js';
import { createBridgeServer } from '../bridge.js';

// A local stdio peer: exercise the real process, ACP and HTTP code without a login.
const peer = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const sessionId = String(process.pid);
const send = obj => console.log(JSON.stringify({jsonrpc: '2.0', ...obj}));
for await (const line of createInterface({input: process.stdin})) {
  const {method, params, id} = JSON.parse(line);
  appendFileSync(new URL('trace', import.meta.url), JSON.stringify({sessionId,method,params})+'\\n');
  let result = {};
  if (method === 'initialize') result = {agentCapabilities:{sessionCapabilities:{close:{}}}};
  if (method === 'session/new') result = {sessionId};
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text.includes('FAIL_TURN')) { send({id,error:{code:-32000,message:'test failure'}}); continue; }
    if (text.includes('EMPTY_TURN')) { send({id,result:{stopReason:'end_turn'}}); continue; }
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_thought_chunk',
      content:{type:'text',text:'test-reasoning'}}}});
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:'山谷的松树在风中轻轻摇晃。'}}}});
    if (text.includes('HOLD_TURN')) { globalThis.holdId = id; continue; }
    result = {stopReason:'end_turn',usage:{inputTokens:10,outputTokens:4}};
  }
  if (method === 'session/cancel') send({id:globalThis.holdId,result:{stopReason:'cancelled'}});
  if (id != null) send({id,result});
}
`;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-test-'));
  const agyPath = path.join(dir, 'peer.mjs');
  fs.writeFileSync(agyPath, peer, { mode: 0o700 });
  const workspacesRoot = path.join(dir, 'workspaces');
  const pool = new SessionPool({ agyPath, workspacesRoot, useSandbox: false, turnTimeoutMs: 3000 });
  t.after(async () => {
    await pool.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const events = method => fs.readFileSync(path.join(dir, 'trace'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(e => e.method === method);
  return { pool, events, workspacesRoot };
}
const messages = [
  { role: 'system', content: '角色设定' }, { role: 'assistant', content: '山谷里有一座古老的木屋。' },
  { role: 'user', content: '走出木屋' },
];
const model = 'test-high';

test('stateless: each request gets the entire ordered prompt and is closed before returning', async t => {
  const { pool, events, workspacesRoot } = setup(t);
  const full = [...messages, { role: 'system', content: '深度注入' },
    { role: 'assistant', tool_calls: [{ function:{ name: 'submit', arguments: '{"response":"上一轮正文"}' }}] },
    { role: 'tool', content: '工具结果' }, { role: 'user', content: [{ type: 'text', text: '继续前进' }] }];
  for (let i = 0; i<2; i++) {
    const result = await pool.runChatTurn({ messages: full, model, sessionMode: 'stateless' });
    assert.equal(result.reused, false);
    assert.equal(pool.sessions.size, 0);
    assert.equal(events('session/close').length, i+1);
    assert.deepEqual(fs.readdirSync(workspacesRoot), []);
  }
  const turns = events('session/prompt');
  assert.notEqual(turns[0].sessionId, turns[1].sessionId);
  for (const { params } of turns) {
    assert.match(params.prompt[0].text, /角色设定.*古老的木屋.*走出木屋.*深度注入.*上一轮正文.*工具结果.*继续前进/s);
  }
  assert.equal(pool.getStats().totals.turns, 2);
});

async function http(t, pool, defaults = {}) {
  const bridge = createBridgeServer({ port: 0, sessionPool: pool, getModels: async () => [model],
    getRuntimeOptions:() => ({ inlineErrors: false, ...defaults }) });
  await bridge.start();
  t.after(() => bridge.close());
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
  const post = (prefix, params = {}) => fetch(base + prefix + '/v1/chat/completions', {
    method: 'POST', body: JSON.stringify({ model, messages, ...params }),
  });
  return { base, post };
}

test('background plugin between story turns does not replace, advance or reset the story', async t => {
  const { pool, events } = setup(t);
  const { base, post } = await http(t, pool);
  assert.equal((await (await fetch(base+'/background/v1/models')).json()).data[0].id, model);
  const reply = (await (await post('')).json()).choices[0].message;
  const story = [...pool.sessions.values()][0];
  const before = structuredClone(pool.chatLineageCores);
  const sse = await (await post('/background', { stream: true })).text();
  assert.match(sse, /山谷的松树/);
  assert.match(sse, /\[DONE\]/);
  assert.equal([...pool.sessions.values()][0], story);
  assert.deepEqual(pool.chatLineageCores, before);
  assert.equal(story.turnCount, 1);
  assert.equal((await post('', { messages: [...messages, reply, { role: 'user', content: '往河边走' }] })).status, 200);
  const [first, plugin, next] = events('session/prompt');
  assert.equal(first.sessionId, next.sessionId);
  assert.notEqual(first.sessionId, plugin.sessionId);
  assert.match(plugin.params.prompt[0].text, /角色设定/);
  assert.doesNotMatch(next.params.prompt[0].text, /角色设定/);
  assert.match(next.params.prompt[0].text, /往河边走/);
});

test('explicit routes and overrides take precedence; typos/conflicts cannot fall into story', async t => {
  const { pool, events } = setup(t);
  const { post } = await http(t, pool, { sessionMode: 'stateless' });
  assert.equal((await post('')).status, 200);
  assert.equal(pool.sessions.size, 0);
  assert.equal((await post('/story')).status, 200);
  assert.equal(pool.sessions.size, 1);
  const key = [...pool.sessions.keys()][0];
  assert.equal((await post('/stateless')).status, 200);
  assert.equal((await post('', { agy_session_mode: 'background' })).status, 200);
  assert.deepEqual([...pool.sessions.keys()], [key]);
  assert.equal((await post('/background', { agy_session_mode: 'story' })).status, 400);
  assert.equal((await post('', { agy_session_mode: 'typo', stream: true })).status, 400);
  assert.equal(events('session/prompt').length, 4);
  assert.equal(events('session/close').length, 3);
});

test('background: machine-readable errors instead of inline messages, even with story hints on', async t => {
  const { pool, workspacesRoot } = setup(t);
  pool.includeThoughts = true;
  const { post } = await http(t, pool, { inlineErrors: true });
  for (const content of ['FAIL_TURN', 'EMPTY_TURN']) {
    const response = await post('/background', { messages: [{ role: 'user', content }] });
    assert.equal(response.status, 502);
    assert.ok((await response.json()).error);
    const sse = await (await post('/background', { messages: [{ role: 'user', content }], stream: true })).text();
    assert.match(sse, /"error":/);
    assert.doesNotMatch(sse, /"content":"[^" ]/);
  }
  const success = await post('', { agy_session_mode: 'background' });
  assert.equal(success.headers.get('x-agy-session-mode'), 'background');
  assert.doesNotMatch(await success.text(), /test-reasoning/);
  assert.equal(pool.lastTurnMetrics, null);
  assert.equal(pool.totals.turns, 1);
  assert.deepEqual(fs.readdirSync(workspacesRoot), []);
});

test('timeout, cancel and queued abort release the lock and clean up isolated clients', async t => {
  const { pool, events, workspacesRoot } = setup(t);
  const slow = { sessionMode: 'background', messages: [{ role: 'user', content: 'HOLD_TURN' }], model };
  const signaler = new AbortController();
  let notify;
  const started = new Promise(resolve => notify = resolve);
  const first = pool.runChatTurn({ ...slow, signal: signaler.signal, onChunk: notify });
  await started;
  assert.ok(pool.isBusy());
  const queuedSignal = new AbortController();
  const queued = pool.runChatTurn({ ...slow, signal: queuedSignal.signal });
  queuedSignal.abort();
  signaler.abort();
  assert.equal((await first).aborted, true);
  assert.equal((await queued).aborted, true);
  pool.turnTimeoutMs = 100;
  assert.equal((await pool.runChatTurn(slow)).timedOut, true);
  assert.equal(events('session/new').length, 2);
  assert.equal(events('session/cancel').length, 2);
  assert.equal(events('session/close').length, 2);
  assert.equal(pool.isBusy(), false);
  assert.deepEqual(fs.readdirSync(workspacesRoot), []);
});

test('shutdown cancels temporary client and prevents a queued story from starting', async t => {
  const { pool, events, workspacesRoot } = setup(t);
  let notify;
  const started = new Promise(resolve => notify = resolve);
  const pending = pool.runChatTurn({ sessionMode: 'stateless', model, onChunk: notify, messages: [{ role: 'user', content: 'HOLD_TURN' }] });
  await started;
  const queued = pool.runChatTurn({ model, messages });
  await pool.closeAll();
  assert.equal((await pending).aborted, true);
  assert.equal((await queued).aborted, true);
  assert.equal(events('session/new').length, 1);
  assert.deepEqual(fs.readdirSync(workspacesRoot), []);
});

test('saved mode overrides environment; invalid modes cannot silently enable reuse', t => {
  const old = process.env.AGY_ACP_SESSION_MODE;
  t.after(() => { if (old === undefined) delete process.env.AGY_ACP_SESSION_MODE; else process.env.AGY_ACP_SESSION_MODE = old; });
  delete process.env.AGY_ACP_SESSION_MODE;
  assert.equal(loadSessionMode(), 'story');
  process.env.AGY_ACP_SESSION_MODE = 'stateless';
  assert.equal(loadSessionMode(), 'stateless');
  assert.equal(loadSessionMode('background'), 'background');
  assert.throws(() => loadSessionMode('invalid'), /Invalid sessionMode/);
});

test('abort before generation cannot send a prompt or leave a live workspace', async t => {
  const { pool, events, workspacesRoot } = setup(t);
  const controller = new AbortController();
  const result = await pool.runChatTurn({ model, messages, sessionMode: 'background', signal: controller.signal, onStart:() => controller.abort() });
  assert.ok(result.aborted);
  assert.equal(events('session/prompt').length, 0);
  assert.equal(events('session/close').length, 1);
  assert.deepEqual(fs.readdirSync(workspacesRoot), []);
});