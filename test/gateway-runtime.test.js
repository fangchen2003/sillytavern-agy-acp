import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../gateway/runtime.js';

const model = 'example-3';
const user = content => ({ role: 'user', content });
const reply = { role: 'assistant', content: 'Noted.' };
const initial = [user('first')];
const next = [...initial, reply, user('next')];

function setup(t, overrides = {}) {
  const calls = [], records = [], clients = [];
  const store = { active: () => true, record: entry => records.push(entry) };
  function makeClient({ cwd }) {
    const client = {
      cwd, closed: 0, currentModel: null,
      async start() {}, async newSession() {},
      async setModel(id) { this.currentModel = id; },
      async prompt(text, { onChunk }) {
        calls.push({ client, text });
        onChunk?.(reply.content);
        return { text: reply.content, finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 1 } };
      },
      isAlive() { return !this.closed; },
      async close() { this.closed++; },
    };
    clients.push(client);
    return client;
  }
  const api = createRuntime({store, dataDir: '.', makeClient, fetchModels: async () => ({ok:true, models:[model]}), ...overrides});
  t.after(() => api.close());
  function generate(extra = {}) {
    return api.generate({appId: 'A', model, sessionMode: 'story', sessionId: 'same',
      messages: initial, signal: new AbortController().signal, ...extra});
  }
  return {api, calls, records, clients, store, generate};
}

test('namespace stories by application, session and exact prefix; temporary requests never advance stories', async t => {
  const {calls, records, clients, generate} = setup(t);
  await generate();
  await generate({appId:'B', messages:next});
  await generate({sessionId:'other', messages:next});
  for (const sessionMode of ['background','stateless']) {
    await generate({sessionMode, messages:next});
    assert.equal(clients.at(-1).closed,1);
  }
  await generate({messages:next});
  assert.equal(calls[0].client, calls[5].client);
  assert.equal(new Set(clients.map(c => c.cwd)).size,5);
  for (const call of calls.slice(1,5)) assert.match(call.text,/first.*Noted.*next/s);
  assert.equal(calls[5].text,'next');
  await generate({messages:[user('edit'),reply,user('changed')]});
  assert.equal(clients[0].closed,1);
  assert.match(calls.at(-1).text,/edit.*changed/s);
  assert.equal(records.length,7);
  assert.doesNotMatch(JSON.stringify(records),/first|Noted|same/);
});

test('one active turn; queue limits, cancellation and revocation are enforced before dispatch', async t => {
  const {generate,store,calls,api} = setup(t, {maxQueue:1});
  const first = generate();
  const ctrl = new AbortController();
  const waiting = generate({appId:'B', signal:ctrl.signal});
  const overflow = generate({appId:'C'});
  ctrl.abort();
  const revoked = generate({appId:'D'});
  store.active = id => id !== 'D';
  const outcomes = await Promise.allSettled([first, waiting, overflow, revoked]);
  assert.deepEqual(outcomes.map(r => r.reason?.statusCode),[undefined,499,429,401]);
  assert.equal(calls.length,1);
  await api.close();
  await assert.rejects(generate(),{statusCode:503});
});

test('does not cache incomplete turns; quota and models are cached without leaking CLI output', async t => {
  let models = 0, quota = 0;
  const {api,generate,records,clients} = setup(t,{
    fetchModels:async () => { models++; return {ok:true, models:[model]}; },
    fetchQuota:async () => { quota++; return {ok:true,groups:[{name:'Gemini',buckets:[]}],description:'sensitive'}; },
  });
  await generate();
  clients[0].prompt = async () => ({timedOut:true,text:'partial'});
  await assert.rejects(generate({messages:next}),{statusCode:504});
  assert.equal(records.at(-1).status,'timeout');
  assert.equal(clients[0].closed,1);
  await assert.rejects(generate({model:'missing'}),{statusCode:404});
  assert.equal(clients.length,1);
  const data = await Promise.all([api.models(),api.quota(),api.quota()]);
  assert.doesNotMatch(JSON.stringify(data),/sensitive/);
  assert.deepEqual([models,quota],[1,1]);
});

test('rejects unknown model names without writing client data, and never falls back on a failed switch', async t => {
  const {generate,records} = setup(t, {makeClient: () => ({
    async start() {}, async newSession() {}, async setModel() {}, async close() {},
    async prompt() {assert.fail('must not generate using the wrong model');},
  })});
  await assert.rejects(generate({model:'sensitive client input'}), {statusCode:404});
  assert.equal(records.at(-1).model,null);
  await assert.rejects(generate(), {statusCode:502,publicMessage:'Unable to select requested model'});
});

test('a busy gateway advises retry; expiry clears the slot; shutdown cancels the active request', async t => {
  const {api,generate} = setup(t,{maxQueue:1, waitMs:25, makeClient:() => ({
    async start() {}, async newSession() {}, async setModel(id) {this.currentModel=id;}, async close() {},
    async prompt(_, {signal}) {
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({aborted:true}), {once:true}));
    },
  })});
  const first = assert.rejects(generate(),{statusCode:499});
  const second = assert.rejects(generate(),{statusCode:429,publicMessage:'Queue wait expired'});
  const third = await generate().catch(err => err);
  await second;
  await api.close();
  await first;
  assert.equal(third.statusCode,429);
  assert.equal(third.retryAfter,5);
});

test('zero waiting slots still allow sequential awaited calls', async t => {
  const {generate} = setup(t, {maxQueue:0});
  await generate();
  await generate({messages:next});
});

test('only complete answers become reusable story history', async t => {
  const {clients,generate} = setup(t);
  await generate();
  clients[0].prompt = async () => ({text:'partial',stopReason:'max_tokens',finishReason:'length'});
  assert.equal((await generate({messages:next})).finishReason,'length');
  assert.equal(clients[0].closed,1);
});
