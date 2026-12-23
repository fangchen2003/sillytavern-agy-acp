import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A local protocol fixture, no AGY account or network access needed.
const peer = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv[2] === 'models') {
  console.log('example-3');
  process.exit(0);
}
let count = 0;
for await (const line of createInterface({input:process.stdin})) {
  const {method,id} = JSON.parse(line);
  const send = info => console.log(JSON.stringify({jsonrpc:'2.0', ...info}));
  const sessionId = String(process.pid);
  let result = {};
  if (method === 'session/new') result = {sessionId};
  if (method === 'session/prompt') {
    send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:'turn ' + (++count)}}}});
    result = {stopReason:'end_turn',usage:{inputTokens:10,outputTokens:2,totalTokens:12}};
  }
  if (id != null) send({id,result});
}`;

test('key CLI, listener, routing, ACP, SQLite persistence and live revocation', {timeout:15000}, async t => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(),'gateway-test-'));
  const env = {...process.env, AGY_GATEWAY_DATA:dir, AGY_GATEWAY_PORT:'0', AGY_ACP_BIN:path.join(dir,'peer.mjs')};
  writeFileSync(env.AGY_ACP_BIN, peer, {mode:0o700});
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child,'exit');
    }
  }
  t.after(async () => { await stop(); rmSync(dir,{recursive:true,force:true}); });
  const keys = (...args) => JSON.parse(execFileSync(process.execPath,['gateway/keys.js',...args],
    {cwd, env, stdio:['ignore','pipe','pipe']}));
  const a = keys('create','one'), b = keys('create','two');
  async function start() {
    child = spawn(process.execPath,['gateway/server.js'],{cwd, env, stdio:['ignore','pipe','inherit']});
    const rl = createInterface({input:child.stdout});
    const [line] = await Promise.race([once(rl,'line'),once(child,'exit')]);
    return String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  }
  let url = await start();
  assert.ok(url);
  const get = (route, key, payload) => fetch(url+route, {method:payload ? 'POST':'GET',
    headers: {Authorization:'Bearer '+key.token,'Content-Type':'application/json'},body:JSON.stringify(payload)});
  assert.equal((await fetch(url+'/v1/models')).status,401);
  assert.equal((await get('/v1/models',a)).status,200);
  const adminToken = execFileSync(process.execPath,['gateway/admin-token.js'],
    {cwd,env,stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim();
  const admin = (action,body) => fetch(`${url}/admin/api/${action}`, {
    method:body ? 'POST' : 'GET',
    headers:{Authorization:'Bearer '+adminToken,Origin:url,'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
  const state = async () => (await admin('state')).json();
  for (const asset of ['', 'admin.js', 'admin.css']) {
    const response = await fetch(url+'/admin/'+asset);
    assert.equal(response.status,200,asset);
    assert.ok((await response.text()).length > 100);
  }
  const settings = {maxQueue:3,maxSessions:2,idleMinutes:10,timeoutSeconds:80,waitSeconds:10};
  assert.equal((await admin('settings',settings)).status,200);
  assert.deepEqual((await state()).runtime.settings,settings);
  const chat = '/v1/chat/completions';
  const first = {model:'example-3',messages:[{role:'user',content:'start'}],agy_session_id:'same'};
  const data = await (await get('/story'+chat,a,first)).json();
  assert.equal(data.choices[0].message.content,'turn 1');
  const second = {...first,messages:[...first.messages,data.choices[0].message,{role:'user',content:'more'}]};
  assert.equal((await (await get('/story'+chat,b,second)).json()).choices[0].message.content,'turn 1');
  assert.equal((await (await get('/story'+chat,a,second)).json()).choices[0].message.content,'turn 2');
  const stream = await get(chat,a,{...second,stream:true,stream_options:{include_usage:true}});
  assert.equal(stream.headers.get('x-agy-session-mode'),'stateless');
  assert.match(await stream.text(),/turn 1.*total_tokens.*\[DONE\]/s);
  const screen = await state();
  assert.equal(screen.runtime.sessions.length,2);
  assert.equal(screen.recent.length,4);
  assert.doesNotMatch(JSON.stringify(screen),/turn 1|same|Bearer/);
  const entry = screen.runtime.sessions.find(item => item.appId === a.appId);
  assert.equal(entry.turns,2);
  assert.equal((await admin('sessions/close',{id:entry.id})).status,200);
  assert.equal((await state()).runtime.sessions.length,1);
  assert.equal((await admin('keys/disable',{appId:b.appId})).status,200);
  assert.equal((await state()).runtime.sessions.length,0);
  assert.equal((await get('/v1/models',b)).status,401);
  assert.equal((await admin('keys/enable',{appId:b.appId})).status,200);
  assert.equal((await get('/v1/models',b)).status,200);
  keys('revoke',b.appId);
  assert.equal((await get(chat,b,first)).status,401);
  await stop();
  url = await start();
  assert.deepEqual((await state()).runtime.settings,settings);
  const report = await (await get('/v1/usage',a)).json();
  assert.equal(report.requests,3);
  assert.equal(report.totalTokens,36);
  assert.doesNotMatch(JSON.stringify(report),/turn 1|same|Bearer/);
});
