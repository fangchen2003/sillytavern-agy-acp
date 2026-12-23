import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../gateway/store.js';

const execFileAsync = promisify(execFile);
const KEYS_CLI = path.resolve('gateway/keys.js');

function makeScratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gateway-store-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function readAllDbBytes(dataDir) {
  let combined = '';
  for (const name of fs.readdirSync(dataDir)) {
    const full = path.join(dataDir, name);
    if (fs.statSync(full).isFile()) {
      combined += fs.readFileSync(full).toString('latin1');
    }
  }
  return combined;
}

function runKeysCli(args, { env = {}, cwd } = {}) {
  const childEnv = { ...process.env, ...env };
  if (!('AGY_GATEWAY_DATA' in env)) {
    delete childEnv.AGY_GATEWAY_DATA;
  }
  try {
    const stdout = execFileSync(process.execPath, [KEYS_CLI, ...args], {
      cwd,
      env: childEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString('utf8') ?? '',
      stderr: err.stderr?.toString('utf8') ?? '',
    };
  }
}

test('openStore creates private 0700 dir and 0600 WAL sqlite db with sync API', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'nested', 'private-gateway');
  const store = openStore(dataDir);
  t.after(() => store.close());

  for (const fn of ['issue', 'revoke', 'list', 'authenticate', 'active', 'record', 'usage', 'close']) {
    assert.equal(typeof store[fn], 'function');
  }

  assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
  const dbFiles = fs.readdirSync(dataDir).filter((f) => f.endsWith('.db') || f.endsWith('.sqlite'));
  assert.equal(dbFiles.length, 1);
  const dbPath = path.join(dataDir, dbFiles[0]);
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);

  const probe = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => probe.close());
  const modeRow = probe.prepare('PRAGMA journal_mode').get();
  assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');
});

test('issue, list, authenticate, active store only SHA-256 digest and never plaintext token', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'store');
  const store = openStore(dataDir);
  t.after(() => store.close());

  const first = store.issue('SillyTavern-local');
  const second = store.issue('VS Code_1.2');

  assert.deepEqual(Object.keys(first).sort(), ['appId', 'token']);
  assert.match(first.appId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.match(first.token, /^agy-[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.appId, second.appId);
  assert.notEqual(first.token, second.token);

  assert.equal(store.authenticate(first.token), first.appId);
  assert.equal(store.authenticate(second.token), second.appId);
  assert.equal(store.active(first.appId), true);
  assert.equal(store.active(second.appId), true);
  assert.equal(store.active('00000000-0000-4000-8000-000000000000'), false);
  assert.equal(store.active(null), false);

  const items = store.list();
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ['appId', 'createdAt', 'label', 'revokedAt']);
    assert.equal(item.revokedAt, null);
    assert.equal(Number.isNaN(Date.parse(item.createdAt)), false);
    assert.equal('token' in item, false);
    assert.equal('digest' in item, false);
    assert.equal('tokenHash' in item, false);
    assert.equal('token_hash' in item, false);
  }
  assert.equal(items[0].label, 'SillyTavern-local');
  assert.equal(items[1].label, 'VS Code_1.2');

  const rawBytes = readAllDbBytes(dataDir);
  assert.equal(rawBytes.includes(first.token), false);
  assert.equal(rawBytes.includes(second.token), false);

  const expectedDigest = crypto.createHash('sha256').update(first.token, 'utf8').digest('hex');
  assert.equal(rawBytes.includes(expectedDigest), true);
});

test('issue constrains labels to short 1-48 safe human-readable strings', (t) => {
  const root = makeScratch(t);
  const store = openStore(path.join(root, 'store'));
  t.after(() => store.close());

  const min = store.issue('a');
  const max = store.issue('A'.repeat(48));
  assert.equal(store.active(min.appId), true);
  assert.equal(store.active(max.appId), true);

  const badLabels = [
    '',
    '   ',
    'a'.repeat(49),
    'bad\nlabel',
    'bad\rlabel',
    'bad\tlabel',
    'bad\0label',
    '<script>x</script>',
    '../escape',
    'dir/name',
    'semi;colon',
    '-leading-dash',
    null,
    undefined,
    12345,
  ];
  for (const bad of badLabels) {
    assert.throws(() => store.issue(bad), `expected label ${JSON.stringify(bad)} to be rejected`);
  }
});

test('revoke is idempotent soft revoke and authenticate denies invalid and revoked tokens', (t) => {
  const root = makeScratch(t);
  const store = openStore(path.join(root, 'store'));
  t.after(() => store.close());

  const a = store.issue('app-a');
  const b = store.issue('app-b');

  assert.equal(store.revoke(a.appId), true);
  assert.equal(store.active(a.appId), false);
  assert.equal(store.authenticate(a.token), null);
  assert.equal(store.active(b.appId), true);
  assert.equal(store.authenticate(b.token), b.appId);

  const revokedAtFirst = store.list().find((x) => x.appId === a.appId).revokedAt;
  assert.ok(revokedAtFirst);

  assert.equal(store.revoke(a.appId), true);
  const revokedAtSecond = store.list().find((x) => x.appId === a.appId).revokedAt;
  assert.equal(revokedAtSecond, revokedAtFirst);

  assert.equal(store.revoke('nonexistent-id'), false);
  assert.equal(store.revoke(null), false);

  for (const badToken of [
    null,
    undefined,
    '',
    123,
    {},
    'agy-short',
    `Bearer ${b.token}`,
    `${b.token} `,
    `${b.token}\n`,
    `agy-${'A'.repeat(43)}`,
  ]) {
    assert.equal(store.authenticate(badToken), null);
  }
});

test('record saves only whitelisted fields, normalizes numbers, isolates usage, and caps recent at 20', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'store');
  const store = openStore(dataDir);
  t.after(() => store.close());

  const appA = store.issue('app-a');
  const appB = store.issue('app-b');

  assert.deepEqual(store.usage(appA.appId), {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedReadTokens: 0,
    recent: [],
  });

  const secrets = {
    prompt: 'SECRET_PROMPT_CANARY_98765',
    response: 'SECRET_RESPONSE_CANARY_54321',
    sessionId: 'SECRET_SESSION_CANARY_11111',
    token: appA.token,
    stack: 'SECRET_STACK_TRACE_CANARY_22222',
  };

  store.record({
    appId: appA.appId,
    model: 'gemini-pro',
    sessionMode: 'stateless',
    status: 'ok',
    durationMs: 123.6,
    usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 40 },
    ...secrets,
  });

  store.record({
    appId: appA.appId,
    model: 'gemini-flash',
    sessionMode: 'background',
    status: 'error',
    durationMs: -50,
    usage: null,
  });

  store.record({
    appId: appA.appId,
    model: 'gemini-pro',
    sessionMode: 'story',
    status: 'cancelled',
    durationMs: '45.2',
    usage: {
      inputTokens: '10',
      outputTokens: 5.4,
      totalTokens: Number.POSITIVE_INFINITY,
      cachedReadTokens: -7,
    },
  });

  store.record({
    appId: appA.appId,
    model: 'gemini-pro',
    sessionMode: 'stateless',
    status: 'timeout',
    durationMs: Number.NaN,
    usage: {
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 35,
      cachedReadTokens: true,
    },
  });

  const normalizedCheck = store.usage(appA.appId).recent;
  assert.equal(normalizedCheck.length, 4);
  assert.deepEqual(
    normalizedCheck.map(({ status, durationMs, inputTokens, outputTokens, totalTokens, cachedReadTokens }) => ({
      status,
      durationMs,
      inputTokens,
      outputTokens,
      totalTokens,
      cachedReadTokens,
    })),
    [
      { status: 'timeout', durationMs: 0, inputTokens: 20, outputTokens: 10, totalTokens: 35, cachedReadTokens: 0 },
      { status: 'cancelled', durationMs: 45, inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedReadTokens: 0 },
      { status: 'error', durationMs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0 },
      { status: 'ok', durationMs: 124, inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 40 },
    ],
  );

  for (let i = 0; i < 21; i++) {
    store.record({
      appId: appA.appId,
      model: `model-${i}`,
      sessionMode: 'stateless',
      status: 'ok',
      durationMs: i + 1,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, cachedReadTokens: 0 },
    });
  }

  store.record({
    appId: appB.appId,
    model: 'other-model',
    sessionMode: 'story',
    status: 'ok',
    durationMs: 500,
    usage: { inputTokens: 999, outputTokens: 1, totalTokens: 1000, cachedReadTokens: 500 },
  });

  const usageA = store.usage(appA.appId);
  assert.equal(usageA.requests, 25);
  assert.equal(usageA.inputTokens, 100 + 0 + 10 + 20 + 21);
  assert.equal(usageA.outputTokens, 25 + 0 + 5 + 10 + 42);
  assert.equal(usageA.totalTokens, 125 + 0 + 15 + 35 + 63);
  assert.equal(usageA.cachedReadTokens, 40);
  assert.equal(usageA.recent.length, 20);
  assert.equal(usageA.recent[0].model, 'model-20');
  assert.equal(usageA.recent[19].model, 'model-1');

  for (const rec of usageA.recent) {
    assert.deepEqual(
      Object.keys(rec).sort(),
      [
        'cachedReadTokens',
        'createdAt',
        'durationMs',
        'inputTokens',
        'model',
        'outputTokens',
        'sessionMode',
        'status',
        'totalTokens',
      ],
    );
    assert.equal(Number.isNaN(Date.parse(rec.createdAt)), false);
  }

  const usageB = store.usage(appB.appId);
  assert.equal(usageB.requests, 1);
  assert.equal(usageB.inputTokens, 999);
  assert.equal(usageB.outputTokens, 1);
  assert.equal(usageB.totalTokens, 1000);
  assert.equal(usageB.cachedReadTokens, 500);
  assert.equal(usageB.recent.length, 1);
  assert.equal(usageB.recent[0].model, 'other-model');

  for (const badStatus of ['OK', 'failed', '200', 200, '', null, undefined]) {
    assert.throws(() =>
      store.record({
        appId: appA.appId,
        model: 'm',
        sessionMode: 'stateless',
        status: badStatus,
        durationMs: 1,
        usage: null,
      }),
    );
  }

  assert.throws(() =>
    store.record({
      appId: 'unknown-app-id',
      model: 'm',
      sessionMode: 'stateless',
      status: 'ok',
      durationMs: 1,
      usage: null,
    }),
  );

  const rawBytes = readAllDbBytes(dataDir);
  for (const secretVal of Object.values(secrets)) {
    assert.equal(rawBytes.includes(secretVal), false, `secret leaked into sqlite: ${secretVal}`);
  }

  // Soft-revoked app retains history and can still finish recording an in-flight request
  assert.equal(store.revoke(appB.appId), true);
  store.record({
    appId: appB.appId,
    model: 'other-model',
    sessionMode: 'story',
    status: 'cancelled',
    durationMs: 10,
    usage: { inputTokens: 1, outputTokens: 0 },
  });
  assert.equal(store.usage(appB.appId).requests, 2);
  assert.equal(store.usage(appB.appId).totalTokens, 1001);
});

test('persistence across reopen and concurrent server + CLI access', async (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'concurrent');

  const serverStore = openStore(dataDir);
  t.after(() => serverStore.close());

  // Parallel CLI creates + server writes to exercise WAL + busy_timeout concurrency
  const parallelCreates = await Promise.all(
    [1, 2, 3, 4].map((i) =>
      execFileAsync(process.execPath, [KEYS_CLI, 'create', `Parallel ${i}`], {
        env: { ...process.env, AGY_GATEWAY_DATA: dataDir },
        encoding: 'utf8',
      }),
    ),
  );
  const parallelObjs = parallelCreates.map((r) => JSON.parse(r.stdout));
  assert.equal(parallelObjs.length, 4);
  for (const obj of parallelObjs) {
    assert.equal(serverStore.authenticate(obj.token), obj.appId);
    serverStore.record({
      appId: obj.appId,
      model: 'gemini-pro',
      sessionMode: 'stateless',
      status: 'ok',
      durationMs: 25,
      usage: { inputTokens: 5, outputTokens: 5 },
    });
  }

  const created = runKeysCli(['create', 'CLI Client'], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(created.status, 0, created.stderr);
  const createdObj = JSON.parse(created.stdout);
  assert.match(createdObj.token, /^agy-[A-Za-z0-9_-]{43}$/);
  assert.equal(createdObj.label, 'CLI Client');

  assert.equal(serverStore.authenticate(createdObj.token), createdObj.appId);
  assert.equal(serverStore.active(createdObj.appId), true);

  serverStore.record({
    appId: createdObj.appId,
    model: 'gemini-pro',
    sessionMode: 'stateless',
    status: 'ok',
    durationMs: 75,
    usage: { inputTokens: 12, outputTokens: 8 },
  });

  const listed = runKeysCli(['list'], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(listed.status, 0, listed.stderr);
  const listArr = JSON.parse(listed.stdout);
  assert.equal(Array.isArray(listArr), true);
  assert.equal(listArr.length, 5);
  const cliItem = listArr.find((x) => x.appId === createdObj.appId);
  assert.ok(cliItem);
  assert.equal(cliItem.revokedAt, null);
  assert.equal(listed.stdout.includes(createdObj.token), false);

  const revoked1 = runKeysCli(['revoke', createdObj.appId], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(revoked1.status, 0, revoked1.stderr);
  const revObj1 = JSON.parse(revoked1.stdout);
  assert.equal(revObj1.appId, createdObj.appId);
  assert.equal(revObj1.revoked, true);
  assert.ok(revObj1.revokedAt);

  assert.equal(serverStore.active(createdObj.appId), false);
  assert.equal(serverStore.authenticate(createdObj.token), null);

  const revoked2 = runKeysCli(['revoke', createdObj.appId], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(revoked2.status, 0, revoked2.stderr);
  const revObj2 = JSON.parse(revoked2.stdout);
  assert.equal(revObj2.revokedAt, revObj1.revokedAt);

  // Reopen fresh handle and verify usage + revoked state survived
  serverStore.close();
  serverStore.close(); // idempotent close
  const reopened = openStore(dataDir);
  t.after(() => reopened.close());
  assert.equal(reopened.active(createdObj.appId), false);
  assert.equal(reopened.usage(createdObj.appId).totalTokens, 20);
});

test('CLI defaults to .agy-gateway relative to cwd and handles errors cleanly', (t) => {
  const root = makeScratch(t);

  const created = runKeysCli(['create', 'Cwd Default'], { cwd: root });
  assert.equal(created.status, 0, created.stderr);
  const obj = JSON.parse(created.stdout);
  assert.ok(obj.appId);
  assert.match(obj.token, /^agy-[A-Za-z0-9_-]{43}$/);

  const defaultDir = path.join(root, '.agy-gateway');
  assert.equal(fs.existsSync(defaultDir), true);
  assert.equal(fs.statSync(defaultDir).mode & 0o777, 0o700);

  const badCmd = runKeysCli(['unknown'], { cwd: root });
  assert.notEqual(badCmd.status, 0);
  assert.equal(badCmd.stdout, '');

  const missingLabel = runKeysCli(['create'], { cwd: root });
  assert.notEqual(missingLabel.status, 0);
  assert.equal(missingLabel.stdout, '');

  const badLabel = runKeysCli(['create', 'bad\nlabel'], { cwd: root });
  assert.notEqual(badLabel.status, 0);
  assert.equal(badLabel.stdout, '');

  const unknownRevoke = runKeysCli(['revoke', '00000000-0000-4000-8000-000000000000'], { cwd: root });
  assert.notEqual(unknownRevoke.status, 0);
  assert.equal(unknownRevoke.stdout, '');
});

test('existing shared directories must not be chmodded; unknown revoke argument is never echoed', t => {
  const dir = makeScratch(t);
  const bad = runKeysCli(['revoke','PRIVATE_ARGUMENT'], {cwd:dir});
  assert.equal(bad.status,1);
  assert.doesNotMatch(bad.stderr,/PRIVATE_ARGUMENT/);
  if (process.platform === 'win32') return;
  fs.chmodSync(dir,0o755);
  assert.throws(() => openStore(dir),/private/);
  assert.equal(fs.statSync(dir).mode & 0o777,0o755);
});
