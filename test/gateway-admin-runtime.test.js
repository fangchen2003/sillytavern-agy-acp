import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../gateway/runtime.js';

const MODEL_A = 'example-a';
const MODEL_B = 'example-b';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const user = content => ({ role: 'user', content });
const reply = { role: 'assistant', content: 'SECRET_REPLY_TEXT' };

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFixture(t, overrides = {}) {
  const calls = [];
  const records = [];
  const clients = [];
  const store = {
    active: () => true,
    record: entry => records.push(entry),
  };

  function makeClient({ cwd }) {
    const client = {
      cwd,
      closed: 0,
      currentModel: null,
      promptOptions: [],
      async start() {},
      async newSession() {},
      async setModel(id) { this.currentModel = id; },
      async prompt(text, opts) {
        calls.push({ client, text, opts });
        this.promptOptions.push(opts);
        opts.onChunk?.(reply.content);
        return { text: reply.content, finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2 } };
      },
      isAlive() { return !this.closed; },
      async close() { this.closed++; },
    };
    clients.push(client);
    return client;
  }

  const runtime = createRuntime({
    store,
    dataDir: '.',
    makeClient,
    fetchModels: async () => ({ ok: true, models: [MODEL_A, MODEL_B] }),
    ...overrides,
  });
  t.after(() => runtime.close());

  function generate(extra = {}) {
    return runtime.generate({
      appId: 'app-1',
      model: MODEL_A,
      sessionMode: 'story',
      sessionId: 'SECRET_USER_SESSION_ID',
      messages: [user('SECRET_PROMPT_TEXT')],
      signal: new AbortController().signal,
      ...extra,
    });
  }

  return { runtime, store, calls, records, clients, generate };
}

test('snapshot reports active, verified-only model, queue, parked sessions, settings, and protects privacy', async t => {
  const modelsGate = deferred();
  const promptGate = deferred();
  const { runtime, clients, records, generate } = makeFixture(t, {
    maxQueue: 4,
    maxSessions: 3,
    idleMs: 15 * 60000,
    timeoutMs: 90 * 1000,
    waitMs: 45 * 1000,
    fetchModels: async () => {
      await modelsGate.promise;
      return { ok: true, models: [MODEL_A, MODEL_B] };
    },
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt(text, { signal }) {
          if (promptGate.pending) {
            await promptGate.promise;
          }
          signal?.throwIfAborted?.();
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  // Idle defaults & defensive copy check
  const idleSnap = runtime.snapshot();
  assert.deepEqual(idleSnap, {
    active: null,
    queue: [],
    sessions: [],
    settings: {
      maxQueue: 4,
      maxSessions: 3,
      idleMinutes: 15,
      timeoutSeconds: 90,
      waitSeconds: 45,
    },
  });
  idleSnap.settings.maxQueue = 999;
  idleSnap.queue.push({ fake: true });
  assert.equal(runtime.snapshot().settings.maxQueue, 4);
  assert.equal(runtime.snapshot().queue.length, 0);

  // Start first request; models() has not resolved yet, so model must be null
  promptGate.pending = true;
  const first = generate({
    appId: 'app-alpha',
    model: MODEL_A,
    sessionMode: 'story',
    sessionId: 'SECRET_SESSION_ALPHA',
    messages: [user('SECRET_PROMPT_ALPHA')],
  });
  // Queue second request with an unverified model name
  const second = generate({
    appId: 'app-beta',
    model: 'UNVERIFIED_SECRET_MODEL',
    sessionMode: 'stateless',
    sessionId: 'SECRET_SESSION_BETA',
    messages: [user('SECRET_PROMPT_BETA')],
  });

  const beforeVerify = runtime.snapshot();
  assert.equal(beforeVerify.active.appId, 'app-alpha');
  assert.equal(beforeVerify.active.model, null);
  assert.equal(beforeVerify.active.sessionMode, 'story');
  assert.match(beforeVerify.active.startedAt, ISO_RE);
  assert.equal(beforeVerify.queue.length, 1);
  assert.deepEqual(Object.keys(beforeVerify.queue[0]).sort(), ['appId', 'queuedAt', 'sessionMode']);
  assert.equal(beforeVerify.queue[0].appId, 'app-beta');
  assert.equal(beforeVerify.queue[0].sessionMode, 'stateless');
  assert.match(beforeVerify.queue[0].queuedAt, ISO_RE);
  assert.doesNotMatch(
    JSON.stringify(beforeVerify),
    /SECRET_|UNVERIFIED_SECRET_MODEL/,
  );

  // Release models verification; active.model should become verified MODEL_A
  modelsGate.resolve();
  while (runtime.snapshot().active?.model === null) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const afterVerify = runtime.snapshot();
  assert.equal(afterVerify.active.model, MODEL_A);
  assert.equal(afterVerify.queue.length, 1);

  // Complete first request; second request fails with 404 (unverified model never exposed)
  promptGate.pending = false;
  promptGate.resolve();
  await first;
  await assert.rejects(second, { statusCode: 404 });

  const doneSnap = runtime.snapshot();
  assert.equal(doneSnap.active, null);
  assert.deepEqual(doneSnap.queue, []);
  assert.equal(doneSnap.sessions.length, 1);
  const [session] = doneSnap.sessions;
  assert.deepEqual(Object.keys(session).sort(), ['appId', 'id', 'lastUsedAt', 'model', 'turns']);
  assert.equal(typeof session.id, 'string');
  assert.ok(session.id.length >= 16);
  assert.notEqual(session.id, 'SECRET_SESSION_ALPHA');
  assert.ok(!clients[0].cwd.includes(session.id));
  assert.equal(session.appId, 'app-alpha');
  assert.equal(session.model, MODEL_A);
  assert.match(session.lastUsedAt, ISO_RE);
  assert.equal(session.turns, 1);
  assert.equal(records.at(-1).model, null);
  assert.doesNotMatch(
    JSON.stringify(doneSnap),
    /SECRET_|UNVERIFIED_SECRET_MODEL/,
  );
});

test('snapshot tracks reuse turns, hides active reused session from parked list, and resets on fork', async t => {
  const inFlight = deferred();
  let holdPrompt = false;
  const { runtime, clients, generate } = makeFixture(t, {
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt() {
          if (holdPrompt) await inFlight.promise;
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  const turn1 = [user('turn 1')];
  const turn2 = [...turn1, reply, user('turn 2')];
  const turn3 = [...turn2, reply, user('turn 3')];

  await generate({ messages: turn1 });
  const s1 = runtime.snapshot().sessions[0];
  assert.equal(s1.turns, 1);

  // Hold turn 2 while executing to verify session is removed from parked list while active
  holdPrompt = true;
  const p2 = generate({ messages: turn2 });
  while (!runtime.snapshot().active || runtime.snapshot().active.model === null) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(runtime.snapshot().sessions.length, 0);
  holdPrompt = false;
  inFlight.resolve();
  await p2;

  const s2 = runtime.snapshot().sessions[0];
  assert.equal(s2.id, s1.id);
  assert.equal(s2.turns, 2);

  // Turn 3 increments again
  await generate({ messages: turn3 });
  assert.equal(runtime.snapshot().sessions[0].turns, 3);

  // Stateless and background never park
  await generate({ sessionMode: 'stateless', messages: turn1 });
  await generate({ sessionMode: 'background', messages: turn1 });
  assert.equal(runtime.snapshot().sessions.length, 1);

  // Edited prefix discards old client and parks a brand-new opaque ID with turns = 1
  await generate({ messages: [user('edited'), reply, user('branch')] });
  const sFork = runtime.snapshot().sessions[0];
  assert.notEqual(sFork.id, s1.id);
  assert.equal(sFork.turns, 1);
  assert.equal(clients[0].closed, 1);
});

test('configure validates bounds, updates live before first await, and preserves running job & existing queue wait deadline', async t => {
  const activePrompt = deferred();
  const closeGate = deferred();
  let holdPrompt = false;
  let holdClose = false;
  const seenPromptTimeouts = [];

  const { runtime, clients, generate } = makeFixture(t, {
    maxQueue: 1,
    maxSessions: 3,
    idleMs: 30 * 60000,
    timeoutMs: 300 * 1000,
    waitMs: 40,
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt(_, { timeoutMs }) {
          seenPromptTimeouts.push(timeoutMs);
          if (holdPrompt) await activePrompt.promise;
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() {
          if (holdClose) await closeGate.promise;
          this.closed++;
        },
      };
      clients.push(client);
      return client;
    },
  });

  // Validation rejects out-of-range or malformed inputs without mutating settings
  const baseValid = { maxQueue: 1, maxSessions: 3, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 };
  for (const bad of [
    null,
    [],
    { ...baseValid, unexpected: 1 },
    { ...baseValid, maxQueue: -1 },
    { ...baseValid, maxQueue: 65 },
    { ...baseValid, maxQueue: 1.5 },
    { ...baseValid, maxSessions: 0 },
    { ...baseValid, maxSessions: 17 },
    { ...baseValid, idleMinutes: 0 },
    { ...baseValid, idleMinutes: 1441 },
    { ...baseValid, timeoutSeconds: 4 },
    { ...baseValid, timeoutSeconds: 1801 },
    { ...baseValid, waitSeconds: 0 },
    { ...baseValid, waitSeconds: 1801 },
    { ...baseValid, maxQueue: '2' },
    { maxQueue: 1, maxSessions: 3, idleMinutes: 30, timeoutSeconds: 300 },
  ]) {
    await assert.rejects(() => runtime.configure(bad));
  }
  assert.equal(runtime.snapshot().settings.maxQueue, 1);

  // Park 2 sessions
  await generate({ sessionId: 's1' });
  await generate({ sessionId: 's2' });
  assert.equal(runtime.snapshot().sessions.length, 2);

  // Start an active job and queue one waiting job (with initial 40ms wait deadline)
  holdPrompt = true;
  const running = generate({ sessionMode: 'stateless', appId: 'app-run' });
  while (!runtime.snapshot().active) await new Promise(resolve => setImmediate(resolve));
  const waiting = generate({ sessionMode: 'stateless', appId: 'app-wait' });

  // Call configure with a blocked client.close() so we can inspect synchronous state BEFORE first await completes
  holdClose = true;
  const configPromise = runtime.configure({
    maxQueue: 0,
    maxSessions: 1,
    idleMinutes: 10,
    timeoutSeconds: 60,
    waitSeconds: 600,
  });

  // Synchronously updated BEFORE configure resolves
  const syncSnap = runtime.snapshot();
  assert.deepEqual(syncSnap.settings, {
    maxQueue: 0,
    maxSessions: 1,
    idleMinutes: 10,
    timeoutSeconds: 60,
    waitSeconds: 600,
  });
  assert.equal(syncSnap.sessions.length, 1); // LRU evicted synchronously from snapshot
  assert.equal(syncSnap.active.appId, 'app-run'); // running job uninterrupted
  assert.equal(syncSnap.queue.length, 1); // existing queued job kept

  // New maxQueue: 0 is already live synchronously -> rejects new request immediately
  await assert.rejects(generate({ sessionMode: 'stateless', appId: 'app-overflow' }), { statusCode: 429 });

  // Existing queued job keeps its original 40ms deadline (does NOT stretch to 600s!)
  await assert.rejects(waiting, { statusCode: 429, publicMessage: 'Queue wait expired' });

  // Finish closing evicted session and running job
  holdClose = false;
  closeGate.resolve();
  await configPromise;
  assert.equal(clients[0].closed, 1);
  assert.equal(clients[1].closed, 0);

  holdPrompt = false;
  activePrompt.resolve();
  await running;

  // Next job uses the new 60s timeoutMs
  await generate({ sessionMode: 'stateless', appId: 'app-after' });
  assert.equal(seenPromptTimeouts.at(-2), 300000);
  assert.equal(seenPromptTimeouts.at(-1), 60000);

  // Boundary extremes succeed
  await runtime.configure({ maxQueue: 64, maxSessions: 16, idleMinutes: 1440, timeoutSeconds: 1800, waitSeconds: 1800 });
  await runtime.configure({ maxQueue: 0, maxSessions: 1, idleMinutes: 1, timeoutSeconds: 5, waitSeconds: 1 });
  assert.deepEqual(runtime.snapshot().settings, {
    maxQueue: 0,
    maxSessions: 1,
    idleMinutes: 1,
    timeoutSeconds: 5,
    waitSeconds: 1,
  });
});

test('configure honors LRU eviction and enforces reduced session cap on completion of concurrent executions', async t => {
  let holdPrompt = false;
  let promptGate = deferred();
  const { runtime, clients, generate } = makeFixture(t, {
    maxSessions: 3,
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt() {
          if (holdPrompt) await promptGate.promise;
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  // Park S1, S2, S3 then reuse S1 so LRU order is [S2, S3, S1]
  await generate({ sessionId: 's1', messages: [user('m1')] });
  await generate({ sessionId: 's2', messages: [user('m1')] });
  await generate({ sessionId: 's3', messages: [user('m1')] });
  await generate({ sessionId: 's1', messages: [user('m1'), reply, user('m2')] });
  const idsBefore = runtime.snapshot().sessions.map(s => s.id);
  assert.equal(idsBefore.length, 3);

  // Lower maxSessions 3 -> 2: evicts S2 (clients[1]), keeps S3 and S1
  await runtime.configure({ maxQueue: 8, maxSessions: 2, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 });
  assert.equal(clients[1].closed, 1);
  assert.equal(clients[2].closed, 0);
  assert.equal(clients[0].closed, 0);
  assert.equal(runtime.snapshot().sessions.length, 2);

  // Case A: Start a NEW story S4 while maxSessions = 2 (evicts LRU S3, leaving [S1] parked).
  // While S4 is running, lower maxSessions to 1. S4 must finish uninterrupted and evict S1 on completion!
  holdPrompt = true;
  promptGate = deferred();
  const s4Promise = generate({ sessionId: 's4', messages: [user('m1')] });
  while (!runtime.snapshot().active || runtime.snapshot().active.model === null) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(clients[2].closed, 1); // S3 evicted to make room for S4
  assert.equal(runtime.snapshot().sessions.length, 1); // S1 still parked

  await runtime.configure({ maxQueue: 8, maxSessions: 1, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 });
  assert.equal(runtime.snapshot().active.appId, 'app-1'); // S4 not interrupted
  assert.equal(runtime.snapshot().sessions.length, 1); // S1 still parked while S4 runs

  holdPrompt = false;
  promptGate.resolve();
  await s4Promise;
  assert.equal(clients[0].closed, 1); // S1 evicted when S4 parked under cap=1
  assert.equal(runtime.snapshot().sessions.length, 1);
  assert.equal(runtime.snapshot().sessions[0].turns, 1);

  // Case B: Raise cap to 3, park S5 and S6 alongside S4 -> [S4, S5, S6].
  // Reuse S4 (leaving [S5, S6] parked). While S4 runs, lower cap to 1:
  // configure evicts S5 immediately, leaves S6 parked; when S4 finishes, S6 is evicted and S4 stays with turns=2.
  await runtime.configure({ maxQueue: 8, maxSessions: 3, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 });
  await generate({ sessionId: 's5', messages: [user('m1')] });
  await generate({ sessionId: 's6', messages: [user('m1')] });
  assert.equal(runtime.snapshot().sessions.length, 3);

  const c4 = clients[3];
  const c5 = clients[4];
  const c6 = clients[5];
  holdPrompt = true;
  promptGate = deferred();
  const s4Turn2 = generate({ sessionId: 's4', messages: [user('m1'), reply, user('m2')] });
  while (!runtime.snapshot().active || runtime.snapshot().active.model === null) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(runtime.snapshot().sessions.length, 2); // S5, S6 parked

  await runtime.configure({ maxQueue: 8, maxSessions: 1, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 });
  assert.equal(c5.closed, 1); // S5 evicted immediately by configure
  assert.equal(c6.closed, 0); // S6 still within cap=1 while S4 active
  assert.equal(c4.closed, 0); // active S4 uninterrupted

  holdPrompt = false;
  promptGate.resolve();
  await s4Turn2;
  assert.equal(c6.closed, 1); // S6 evicted on S4 completion
  assert.equal(c4.closed, 0);
  assert.equal(runtime.snapshot().sessions.length, 1);
  assert.equal(runtime.snapshot().sessions[0].turns, 2);
});

test('configure honors idleMinutes changes immediately and via ongoing expiry', async t => {
  let now = 1_700_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = origDateNow; });

  const { runtime, clients, generate } = makeFixture(t, {
    idleMs: 30 * 60000,
    maxSessions: 4,
  });

  // Park S1 at t = 0
  await generate({ sessionId: 's1', messages: [user('m1')] });
  assert.equal(runtime.snapshot().sessions.length, 1);

  // Advance 2 minutes and park S2
  now += 2 * 60000;
  await generate({ sessionId: 's2', messages: [user('m1')] });
  assert.equal(runtime.snapshot().sessions.length, 2);

  // Lower idleMinutes to 1: S1 (age 2m >= 1m) is evicted immediately; S2 (age 0m) stays!
  await runtime.configure({ maxQueue: 8, maxSessions: 4, idleMinutes: 1, timeoutSeconds: 300, waitSeconds: 120 });
  assert.equal(clients[0].closed, 1);
  assert.equal(clients[1].closed, 0);
  assert.equal(runtime.snapshot().sessions.length, 1);

  // Advance 61 seconds: S2 is now expired under the new 1-minute idle limit, so reuse discards it
  now += 61_000;
  await generate({ sessionId: 's2', messages: [user('m1'), reply, user('m2')] });
  assert.equal(clients[1].closed, 1);
  assert.equal(clients.length, 3);
  assert.equal(runtime.snapshot().sessions[0].turns, 1);
});

test('configure applies new waitSeconds only to newly queued tasks and updates idle reaper', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });

  let holdPrompt = false;
  const promptGate = deferred();
  const { runtime, clients, generate } = makeFixture(t, {
    maxQueue: 4,
    maxSessions: 4,
    idleMs: 30 * 60000,
    timeoutMs: 300 * 1000,
    waitMs: 10 * 1000,
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt() {
          if (holdPrompt) await promptGate.promise;
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  // Park one session, then hold a second stateless job active while queueing q1 (10s wait)
  await generate({ sessionId: 'reap-me', messages: [user('hi')] });
  holdPrompt = true;
  const activeJob = generate({ sessionMode: 'stateless', appId: 'app-active' });
  await Promise.resolve();
  await Promise.resolve();

  const q1 = generate({ sessionMode: 'stateless', appId: 'app-q1' });
  let q1Settled = false;
  q1.then(() => { q1Settled = true; }, () => { q1Settled = true; });

  // Lower waitSeconds to 1s and idleMinutes to 1m: q1 must keep its original 10s wait deadline,
  // while newly queued q2 expires after 1s!
  await runtime.configure({
    maxQueue: 4,
    maxSessions: 4,
    idleMinutes: 1,
    timeoutSeconds: 300,
    waitSeconds: 1,
  });

  const q2 = generate({ sessionMode: 'stateless', appId: 'app-q2' });
  t.mock.timers.tick(1000);
  await assert.rejects(q2, { statusCode: 429, publicMessage: 'Queue wait expired' });
  assert.equal(q1Settled, false);
  assert.deepEqual(runtime.snapshot().queue.map(q => q.appId), ['app-q1']);

  // Advancing another 9s hits q1's original 10s deadline
  t.mock.timers.tick(9000);
  await assert.rejects(q1, { statusCode: 429, publicMessage: 'Queue wait expired' });

  // Finish active job, then tick 60s so the reaper closes the parked session under the new 1m idleMinutes
  holdPrompt = false;
  promptGate.resolve();
  await activeJob;
  assert.equal(runtime.snapshot().sessions.length, 1);

  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(clients[0].closed, 1);
  assert.equal(runtime.snapshot().sessions.length, 0);
});

test('closeSession and closeApp evict parked sessions only and never interrupt active jobs', async t => {
  let holdPrompt = false;
  let promptGate = deferred();
  const { runtime, store, clients, generate } = makeFixture(t, {
    maxSessions: 4,
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt() {
          if (holdPrompt) await promptGate.promise;
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  // Park 2 sessions for app-A and 1 session for app-B
  await generate({ appId: 'app-A', sessionId: 'a-1', messages: [user('hi')] });
  await generate({ appId: 'app-A', sessionId: 'a-2', messages: [user('hi')] });
  await generate({ appId: 'app-B', sessionId: 'b-1', messages: [user('hi')] });

  const parked = runtime.snapshot().sessions;
  assert.equal(parked.length, 3);

  // closeSession rejects unknown / user-supplied session IDs
  assert.equal(await runtime.closeSession('a-1'), false);
  assert.equal(await runtime.closeSession('nonexistent'), false);
  assert.equal(await runtime.closeSession(''), false);
  assert.equal(runtime.snapshot().sessions.length, 3);

  // closeSession closes exact parked session by opaque ID, second call returns false
  assert.equal(await runtime.closeSession(parked[0].id), true);
  assert.equal(await runtime.closeSession(parked[0].id), false);
  assert.equal(clients[0].closed, 1);
  assert.equal(runtime.snapshot().sessions.length, 2);

  // Start an active turn reusing app-A's second session (a-2), plus park another app-A session first
  await generate({ appId: 'app-A', sessionId: 'a-3', messages: [user('hi')] });
  const a2Id = runtime.snapshot().sessions.find(s => s.appId === 'app-A').id;
  assert.equal(runtime.snapshot().sessions.length, 3);

  holdPrompt = true;
  promptGate = deferred();
  const activeA = generate({ appId: 'app-A', sessionId: 'a-2', messages: [user('hi'), reply, user('next')] });
  while (!runtime.snapshot().active || runtime.snapshot().active.model === null) {
    await new Promise(resolve => setImmediate(resolve));
  }

  // Attempting to close the active session by its prior opaque ID must return false and not interrupt
  assert.equal(await runtime.closeSession(a2Id), false);

  // Revoke app-A and call closeApp('app-A'): evicts parked a-3, keeps app-B, does not interrupt activeA
  store.active = id => id !== 'app-A';
  await runtime.closeApp('app-A');
  assert.equal(clients[3].closed, 1); // parked a-3 closed
  assert.equal(clients[2].closed, 0); // app-B untouched
  assert.equal(clients[1].closed, 0); // active a-2 uninterrupted
  assert.equal(runtime.snapshot().sessions.map(s => s.appId).join(','), 'app-B');

  // Active job finishes cleanly and does not re-park because app-A is revoked
  holdPrompt = false;
  promptGate.resolve();
  await activeA;
  assert.equal(clients[1].closed, 1);
  assert.equal(runtime.snapshot().sessions.map(s => s.appId).join(','), 'app-B');
});

test('cancellation cleanup is preserved alongside snapshot, closeSession, and live configure', async t => {
  const promptStarted = deferred();
  const { runtime, clients, generate } = makeFixture(t, {
    maxQueue: 2,
    maxSessions: 2,
    makeClient({ cwd }) {
      const client = {
        cwd,
        closed: 0,
        currentModel: null,
        async start() {},
        async newSession() {},
        async setModel(id) { this.currentModel = id; },
        async prompt(_, { signal }) {
          if (clients.length === 1 && client === clients[0] && client.blockOnce) {
            client.blockOnce = false;
            promptStarted.resolve();
            return new Promise(resolve =>
              signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true }),
            );
          }
          return { text: reply.content, finishReason: 'stop' };
        },
        isAlive() { return !this.closed; },
        async close() { this.closed++; },
      };
      clients.push(client);
      return client;
    },
  });

  // Park one session, then reuse it and cancel mid-flight while another request is queued
  await generate({ appId: 'app-active', sessionId: 's1', messages: [user('m1')] });
  clients[0].blockOnce = true;

  const activeCtrl = new AbortController();
  const activeReq = generate({
    appId: 'app-active',
    sessionId: 's1',
    messages: [user('m1'), reply, user('m2')],
    signal: activeCtrl.signal,
  });
  await promptStarted.promise;

  const queuedCtrl = new AbortController();
  const queuedCancelled = generate({ appId: 'app-q1', sessionMode: 'stateless', signal: queuedCtrl.signal });
  const queuedNext = generate({ appId: 'app-q2', sessionMode: 'stateless' });

  assert.equal(runtime.snapshot().queue.length, 2);

  // Cancel the first queued request: immediately disappears from snapshot().queue
  queuedCtrl.abort();
  await assert.rejects(queuedCancelled, { statusCode: 499 });
  assert.deepEqual(runtime.snapshot().queue.map(q => q.appId), ['app-q2']);

  // Update settings concurrently, then cancel the active reused session
  await runtime.configure({ maxQueue: 1, maxSessions: 1, idleMinutes: 5, timeoutSeconds: 60, waitSeconds: 30 });
  activeCtrl.abort();
  await assert.rejects(activeReq, { statusCode: 499 });

  // Cancelled reused client must be closed and not re-parked; queuedNext drains cleanly
  assert.equal(clients[0].closed, 1);
  await queuedNext;
  assert.equal(runtime.snapshot().active, null);
  assert.deepEqual(runtime.snapshot().queue, []);
  assert.deepEqual(runtime.snapshot().sessions, []);
});
