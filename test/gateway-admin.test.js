import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createGatewayServer } from '../gateway/http.js';
import { openStore } from '../gateway/store.js';
import { createAdmin } from '../gateway/admin.js';

async function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'admin-test-'));
  const store = openStore(dir);
  const cli = (...args) => execFileSync(process.execPath, ['gateway/admin-token.js', ...args], {
    env: { ...process.env, AGY_GATEWAY_DATA: dir }, encoding: 'utf8',
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const closed = [];
  const runtime = {
    models: async () => ['local-test'],
    quota: async () => { throw Error('private diagnostics'); },
    snapshot: () => ({ sessions: [], active: null, queue: [] }),
    closeApp: async id => closed.push(id), closeSession: async id => id === 'session-1',
    configure: async () => {},
  };
  const server = createGatewayServer({admin:createAdmin({store, runtime, dataDir:dir}),
    authenticate: token => store.authenticate(token), models: runtime.models});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {
    server.closeAllConnections(); server.close(); store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (route, token, body, extra = {}) => fetch(base+'/admin/api/'+route, {
    method:body === undefined ? 'GET' : 'POST',
    headers:{ ...(token && {Authorization:'Bearer '+token}), 'Content-Type':'application/json', Origin:base, ...extra },
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  return { cli, dir, base, store, request, closed };
}

test('admin defaults locked, separate credential, immediate rotation and revocation', async t => {
  const { cli, dir, base, store, request } = await fixture(t);
  const app = store.issue('test');
  assert.equal((await request('models')).status,401);
  assert.equal((await request('models',app.token)).status,401);
  const token = cli();
  assert.ok(/^admin_[\w-]{43}$/.test(token));
  const file = path.join(dir,'admin.sha256');
  assert.ok(!readFileSync(file,'utf8').includes(token));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777,0o600);
  assert.equal((await fetch(base+'/v1/models',{headers:{Authorization:'Bearer '+token}})).status,401);
  assert.deepEqual(await (await request('models',token)).json(),{models:['local-test']});
  const next = cli();
  assert.equal((await request('models',token)).status,401);
  assert.equal((await request('models',next)).status,200);
  cli('revoke');
  assert.equal((await request('models',next)).status,401);
});

test('local origin, fail-closed routing and bounded JSON admin writes', async t => {
  const { cli, request, base } = await fixture(t);
  const token = cli();
  const badOrigin = {Origin:'https://other.invalid'};
  assert.equal((await request('models',token,undefined,badOrigin)).status,403);
  assert.equal((await request('keys',token,{label:'x'},badOrigin)).status,403);
  const post = {method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}'};
  assert.equal((await fetch(base+'/admin/api/keys',post)).status,403);
  assert.equal((await request('keys',token,{label:'x'},{'Content-Type':'text/plain'})).status,415);
  assert.equal((await request('keys',token,{label:'x'.repeat(8500)})).status,413);
  assert.equal((await request('keys',token,null)).status,400);
  assert.equal((await request('keys',token,{label:'bad;label'})).status,400);
  assert.equal((await request('keys',token,{label:'valid',other:1})).status,400);
  assert.equal((await request('keys',token)).status,404);
  const error = await request('quota',token);
  assert.equal(error.status,503);
  assert.doesNotMatch(await error.text(),/private diagnostics/);
  assert.equal((await fetch(base+'/admin',{redirect:'manual'})).status,302);
  const missing = await fetch(base+'/admin/unknown.js');
  assert.equal(missing.status,404);
  assert.match(missing.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(missing.headers.get('cache-control'),'no-store');
});

test('admin operations preserve accounting and never disclose app secrets in state', async t => {
  const {cli,request,store,closed} = await fixture(t);
  const token = cli();
  const {appId,token:key} = await (await request('keys',token,{label:'Desktop'})).json();
  assert.equal(store.authenticate(key),appId);
  store.record({appId,model:'local-test',sessionMode:'story',status:'ok',durationMs:45,
    usage:{inputTokens:4,outputTokens:5,totalTokens:9,cachedReadTokens:2}});
  const status = async (route,body) => (await request(route,token,body)).status;
  assert.equal(await status('keys/disable',{appId}),200);
  assert.deepEqual(closed,[appId]);
  assert.equal(store.authenticate(key),null);
  assert.equal(await status('keys/enable',{appId}),200);
  assert.equal(store.authenticate(key),appId);
  assert.equal(await status('keys/revoke',{appId}),200);
  assert.equal(await status('keys/enable',{appId}),404);
  assert.equal(store.authenticate(key),null);
  assert.equal(await status('sessions/close',{id:'session-1'}),200);
  assert.equal(await status('sessions/close',{id:'missing'}),404);
  const state = await (await request('state',token)).json();
  assert.equal(state.apps[0].totalTokens,9);
  assert.equal(state.recent[0].appId,appId);
  assert.ok(state.apps[0].revokedAt);
  assert.ok(!JSON.stringify(state).includes(key));
  assert.doesNotMatch(JSON.stringify(state),/tokenHash|token_hash|Bearer/);
  assert.deepEqual(state.runtime.queue,[]);
  const settings = {maxQueue:2,maxSessions:1,idleMinutes:30,timeoutSeconds:35,waitSeconds:10};
  assert.equal(await status('settings',settings),200);
  assert.equal(await status('settings',{...settings,maxQueue:-1}),400);
  assert.equal(await status('settings',{...settings,port:80}),400);
  assert.deepEqual(store.loadSettings(),settings);
});
