import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { openStore, isValidSettings } from '../gateway/store.js';

const execFileAsync = promisify(execFile);
const KEYS_CLI = path.resolve('gateway/keys.js');
const STORE_MODULE_URL = new URL('../gateway/store.js', import.meta.url).href;

function makeScratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gateway-admin-store-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeSyntheticToken() {
  return `agy-${crypto.randomBytes(32).toString('base64url')}`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function createLegacyDb(dataDir, { journalMode = 'WAL' } = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(dataDir, 'gateway.db');
  const fd = fs.openSync(dbPath, 'a', 0o600);
  fs.closeSync(fd);
  fs.chmodSync(dbPath, 0o600);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = ${journalMode};
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE apps (
        app_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL REFERENCES apps(app_id),
        created_at TEXT NOT NULL,
        model TEXT,
        session_mode TEXT,
        status TEXT NOT NULL CHECK (status IN ('ok', 'error', 'cancelled', 'timeout')),
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_read_tokens INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX idx_usage_records_app_id_id
        ON usage_records(app_id, id DESC);
    `);

    const activeAppId = crypto.randomUUID();
    const activeToken = makeSyntheticToken();
    const activeHash = sha256Hex(activeToken);

    const revokedAppId = crypto.randomUUID();
    const revokedToken = makeSyntheticToken();
    const revokedHash = sha256Hex(revokedToken);

    const zeroAppId = crypto.randomUUID();
    const zeroToken = makeSyntheticToken();
    const zeroHash = sha256Hex(zeroToken);

    const insApp = db.prepare(
      'INSERT INTO apps (app_id, label, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    );
    insApp.run(activeAppId, 'Legacy Active', activeHash, '2026-01-01T00:00:00.000Z', null);
    insApp.run(
      revokedAppId,
      'Legacy Revoked',
      revokedHash,
      '2026-01-02T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
    );
    insApp.run(zeroAppId, 'Legacy Zero', zeroHash, '2026-01-04T00:00:00.000Z', null);

    const insUsage = db.prepare(`
      INSERT INTO usage_records (
        app_id, created_at, model, session_mode, status,
        duration_ms, input_tokens, output_tokens, total_tokens, cached_read_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insUsage.run(activeAppId, '2026-01-05T00:00:00.000Z', 'gemini-pro', 'story', 'ok', 200, 100, 50, 150, 20);
    insUsage.run(revokedAppId, '2026-01-06T00:00:00.000Z', 'gemini-flash', 'stateless', 'ok', 120, 300, 100, 400, 80);

    return {
      dbPath,
      active: { appId: activeAppId, token: activeToken, hash: activeHash },
      revoked: { appId: revokedAppId, token: revokedToken, hash: revokedHash },
      zero: { appId: zeroAppId, token: zeroToken, hash: zeroHash },
    };
  } finally {
    db.close();
  }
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

test('additive migration upgrades legacy DB while preserving credentials, revoked state, and usage', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'legacy');
  const seeded = createLegacyDb(dataDir);

  // Confirm pre-migration schema lacks disabled_at
  const before = new DatabaseSync(seeded.dbPath, { readOnly: true });
  const preCols = before.prepare('PRAGMA table_info(apps)').all().map((c) => c.name);
  before.close();
  assert.equal(preCols.includes('disabled_at'), false);

  const store = openStore(dataDir);
  t.after(() => store.close());

  // Column migrated safely
  const after = new DatabaseSync(seeded.dbPath, { readOnly: true });
  t.after(() => after.close());
  const postCols = after.prepare('PRAGMA table_info(apps)').all().map((c) => c.name);
  assert.equal(postCols.includes('disabled_at'), true);

  // Credentials and active/revoked status preserved
  assert.equal(store.authenticate(seeded.active.token), seeded.active.appId);
  assert.equal(store.active(seeded.active.appId), true);
  assert.equal(store.authenticate(seeded.zero.token), seeded.zero.appId);
  assert.equal(store.active(seeded.zero.appId), true);
  assert.equal(store.authenticate(seeded.revoked.token), null);
  assert.equal(store.active(seeded.revoked.appId), false);

  // Usage preserved
  const activeUsage = store.usage(seeded.active.appId);
  assert.equal(activeUsage.requests, 1);
  assert.equal(activeUsage.totalTokens, 150);
  assert.equal(activeUsage.cachedReadTokens, 20);

  const revokedUsage = store.usage(seeded.revoked.appId);
  assert.equal(revokedUsage.requests, 1);
  assert.equal(revokedUsage.totalTokens, 400);

  // Admin stats reflects migrated rows with null disabledAt and proper token sort
  const stats = store.adminStats();
  assert.deepEqual(
    stats.apps.map((a) => ({ appId: a.appId, totalTokens: a.totalTokens, disabledAt: a.disabledAt })),
    [
      { appId: seeded.revoked.appId, totalTokens: 400, disabledAt: null },
      { appId: seeded.active.appId, totalTokens: 150, disabledAt: null },
      { appId: seeded.zero.appId, totalTokens: 0, disabledAt: null },
    ],
  );
  assert.equal(stats.recent.length, 2);
  assert.equal(stats.recent[0].appId, seeded.revoked.appId);
  assert.equal(stats.recent[1].appId, seeded.active.appId);

  // Settings start unset
  assert.equal(store.loadSettings(), null);

  // Migrated active app can be disabled and re-enabled; migrated revoked app cannot
  assert.equal(store.setDisabled(seeded.active.appId, true), true);
  assert.equal(store.authenticate(seeded.active.token), null);
  assert.equal(store.active(seeded.active.appId), false);
  assert.equal(store.setDisabled(seeded.active.appId, false), true);
  assert.equal(store.authenticate(seeded.active.token), seeded.active.appId);
  assert.equal(store.setDisabled(seeded.revoked.appId, false), false);
  assert.equal(store.setDisabled(seeded.revoked.appId, true), false);
});

test('concurrent server and CLI startup safely migrates legacy DB without race failures', async (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'concurrent-migrate');
  const seeded = createLegacyDb(dataDir, { journalMode: 'DELETE' });

  const workerScript = `
    import { openStore } from ${JSON.stringify(STORE_MODULE_URL)};
    const store = openStore(process.env.AGY_GATEWAY_DATA);
    try {
      const stats = store.adminStats();
      const settings = store.loadSettings();
      process.stdout.write(JSON.stringify({ appCount: stats.apps.length, recentCount: stats.recent.length, settings }));
    } finally {
      store.close();
    }
  `;

  const tasks = [
    ...Array.from({ length: 4 }, () =>
      execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], {
        env: { ...process.env, AGY_GATEWAY_DATA: dataDir },
        encoding: 'utf8',
      }),
    ),
    execFileAsync(process.execPath, [KEYS_CLI, 'list'], {
      env: { ...process.env, AGY_GATEWAY_DATA: dataDir },
      encoding: 'utf8',
    }),
    execFileAsync(process.execPath, [KEYS_CLI, 'create', 'Post Migrate CLI'], {
      env: { ...process.env, AGY_GATEWAY_DATA: dataDir },
      encoding: 'utf8',
    }),
  ];

  const results = await Promise.all(tasks);
  for (let i = 0; i < 4; i++) {
    const parsed = JSON.parse(results[i].stdout);
    assert.ok(parsed.appCount >= 3);
    assert.equal(parsed.recentCount, 2);
    assert.equal(parsed.settings, null);
  }
  const cliList = JSON.parse(results[4].stdout);
  assert.ok(cliList.length >= 3);
  const cliCreated = JSON.parse(results[5].stdout);
  assert.ok(cliCreated.appId);

  const store = openStore(dataDir);
  t.after(() => store.close());
  assert.equal(store.authenticate(seeded.active.token), seeded.active.appId);
  assert.equal(store.authenticate(seeded.revoked.token), null);
  assert.equal(store.authenticate(cliCreated.token), cliCreated.appId);
  assert.equal(store.usage(seeded.active.appId).totalTokens, 150);
  assert.equal(store.usage(seeded.revoked.appId).totalTokens, 400);
});

test('setDisabled lifecycle enforces auth rejection, idempotency, persistence, and permanent revoke', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'lifecycle');
  const store = openStore(dataDir);
  t.after(() => store.close());

  const appA = store.issue('App A');
  const appB = store.issue('App B');

  assert.equal(store.active(appA.appId), true);
  assert.equal(store.authenticate(appA.token), appA.appId);

  // Disable A
  assert.equal(store.setDisabled(appA.appId, true), true);
  assert.equal(store.active(appA.appId), false);
  assert.equal(store.authenticate(appA.token), null);
  // B unaffected
  assert.equal(store.active(appB.appId), true);
  assert.equal(store.authenticate(appB.token), appB.appId);

  const disabledAtFirst = store.adminStats().apps.find((a) => a.appId === appA.appId).disabledAt;
  assert.equal(typeof disabledAtFirst, 'string');
  assert.equal(Number.isNaN(Date.parse(disabledAtFirst)), false);

  // Idempotent disable preserves timestamp and returns true
  assert.equal(store.setDisabled(appA.appId, true), true);
  const disabledAtSecond = store.adminStats().apps.find((a) => a.appId === appA.appId).disabledAt;
  assert.equal(disabledAtSecond, disabledAtFirst);

  // In-flight usage record still allowed while disabled
  store.record({
    appId: appA.appId,
    model: 'gemini-pro',
    sessionMode: 'stateless',
    status: 'ok',
    durationMs: 40,
    usage: { inputTokens: 10, outputTokens: 5 },
  });
  assert.equal(store.usage(appA.appId).requests, 1);

  // Re-enable A
  assert.equal(store.setDisabled(appA.appId, false), true);
  assert.equal(store.active(appA.appId), true);
  assert.equal(store.authenticate(appA.token), appA.appId);
  assert.equal(store.adminStats().apps.find((a) => a.appId === appA.appId).disabledAt, null);

  // Idempotent enable returns true
  assert.equal(store.setDisabled(appA.appId, false), true);

  // Disable A again, then persist across reopen
  assert.equal(store.setDisabled(appA.appId, true), true);
  store.close();
  const reopened = openStore(dataDir);
  t.after(() => reopened.close());

  assert.equal(reopened.active(appA.appId), false);
  assert.equal(reopened.authenticate(appA.token), null);
  assert.ok(reopened.adminStats().apps.find((a) => a.appId === appA.appId).disabledAt);

  // Revoke disabled A -> permanent; setDisabled must return false for both true and false
  assert.equal(reopened.revoke(appA.appId), true);
  assert.equal(reopened.active(appA.appId), false);
  assert.equal(reopened.authenticate(appA.token), null);
  assert.equal(reopened.setDisabled(appA.appId, false), false);
  assert.equal(reopened.setDisabled(appA.appId, true), false);
  assert.equal(reopened.active(appA.appId), false);
  assert.equal(reopened.authenticate(appA.token), null);

  // Revoke active B -> permanent; setDisabled must return false
  assert.equal(reopened.revoke(appB.appId), true);
  assert.equal(reopened.setDisabled(appB.appId, true), false);
  assert.equal(reopened.setDisabled(appB.appId, false), false);
  assert.equal(reopened.adminStats().apps.find((a) => a.appId === appB.appId).disabledAt, null);

  // Non-existent / bad appIds return false
  assert.equal(reopened.setDisabled('00000000-0000-4000-8000-000000000000', true), false);
  assert.equal(reopened.setDisabled('00000000-0000-4000-8000-000000000000', false), false);
  assert.equal(reopened.setDisabled('', true), false);
  assert.equal(reopened.setDisabled(null, true), false);
  assert.equal(reopened.setDisabled(undefined, false), false);

  // Non-boolean flag rejected
  const appC = reopened.issue('App C');
  for (const badBool of ['true', 'false', 1, 0, null, undefined, {}]) {
    assert.throws(() => reopened.setDisabled(appC.appId, badBool));
  }
  assert.equal(reopened.active(appC.appId), true);
});

test('adminStats aggregates apps sorted by totalTokens desc, caps global recent at 50, and redacts credentials', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'stats');
  const store = openStore(dataDir);
  t.after(() => store.close());

  const appLow = store.issue('Low Usage');
  const appHigh = store.issue('High Usage');
  const appRevoked = store.issue('Revoked Mid');
  const appZeroActive = store.issue('Zero Active');
  const appZeroRevoked = store.issue('Zero Revoked');

  const allTokens = [appLow, appHigh, appRevoked, appZeroActive, appZeroRevoked].map((a) => a.token);
  const allHashes = allTokens.map(sha256Hex);

  // Record 60 usage entries interleaved across 3 apps to test global recent-50 ordering and totals
  // appHigh: 20 records * 100 total = 2000
  // appRevoked: 20 records * 50 total = 1000
  // appLow: 20 records * 10 total = 200
  const expectedRecentModels = [];
  for (let i = 0; i < 20; i++) {
    const mLow = `low-${i}`;
    store.record({
      appId: appLow.appId,
      model: mLow,
      sessionMode: 'background',
      status: 'ok',
      durationMs: 10 + i,
      usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10, cachedReadTokens: 2 },
    });
    expectedRecentModels.push({ appId: appLow.appId, label: 'Low Usage', model: mLow });

    const mRev = `rev-${i}`;
    store.record({
      appId: appRevoked.appId,
      model: mRev,
      sessionMode: 'story',
      status: i % 2 === 0 ? 'ok' : 'timeout',
      durationMs: 50 + i,
      usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50, cachedReadTokens: 5 },
    });
    expectedRecentModels.push({ appId: appRevoked.appId, label: 'Revoked Mid', model: mRev });

    const mHigh = `high-${i}`;
    store.record({
      appId: appHigh.appId,
      model: mHigh,
      sessionMode: 'stateless',
      status: 'ok',
      durationMs: 100 + i,
      usage: { inputTokens: 70, outputTokens: 30, totalTokens: 100, cachedReadTokens: 15 },
    });
    expectedRecentModels.push({ appId: appHigh.appId, label: 'High Usage', model: mHigh });
  }

  assert.equal(store.setDisabled(appLow.appId, true), true);
  assert.equal(store.revoke(appRevoked.appId), true);
  assert.equal(store.revoke(appZeroRevoked.appId), true);

  const stats = store.adminStats();
  assert.deepEqual(Object.keys(stats).sort(), ['apps', 'recent']);

  // Apps: all 5 included, sorted by totalTokens desc
  assert.equal(stats.apps.length, 5);
  assert.deepEqual(
    stats.apps.map((a) => ({ label: a.label, totalTokens: a.totalTokens })),
    [
      { label: 'High Usage', totalTokens: 2000 },
      { label: 'Revoked Mid', totalTokens: 1000 },
      { label: 'Low Usage', totalTokens: 200 },
      { label: 'Zero Active', totalTokens: 0 },
      { label: 'Zero Revoked', totalTokens: 0 },
    ],
  );

  const expectedAppKeys = [
    'appId',
    'cachedReadTokens',
    'createdAt',
    'disabledAt',
    'inputTokens',
    'label',
    'outputTokens',
    'requests',
    'revokedAt',
    'totalTokens',
  ];
  for (const app of stats.apps) {
    assert.deepEqual(Object.keys(app).sort(), expectedAppKeys);
    assert.equal(Number.isNaN(Date.parse(app.createdAt)), false);
  }

  const highRow = stats.apps[0];
  assert.equal(highRow.requests, 20);
  assert.equal(highRow.inputTokens, 1400);
  assert.equal(highRow.outputTokens, 600);
  assert.equal(highRow.totalTokens, 2000);
  assert.equal(highRow.cachedReadTokens, 300);
  assert.equal(highRow.revokedAt, null);
  assert.equal(highRow.disabledAt, null);

  const revokedRow = stats.apps[1];
  assert.ok(revokedRow.revokedAt);
  assert.equal(revokedRow.disabledAt, null);

  const lowRow = stats.apps[2];
  assert.equal(lowRow.revokedAt, null);
  assert.ok(lowRow.disabledAt);

  const zeroActiveRow = stats.apps[3];
  assert.equal(zeroActiveRow.requests, 0);
  assert.equal(zeroActiveRow.inputTokens, 0);
  assert.equal(zeroActiveRow.outputTokens, 0);
  assert.equal(zeroActiveRow.totalTokens, 0);
  assert.equal(zeroActiveRow.cachedReadTokens, 0);
  assert.equal(zeroActiveRow.revokedAt, null);
  assert.equal(zeroActiveRow.disabledAt, null);

  const zeroRevokedRow = stats.apps[4];
  assert.equal(zeroRevokedRow.requests, 0);
  assert.equal(zeroRevokedRow.totalTokens, 0);
  assert.ok(zeroRevokedRow.revokedAt);

  // Recent: exactly 50 globally, newest first
  assert.equal(stats.recent.length, 50);
  const expectedTop50 = expectedRecentModels.slice(-50).reverse();
  assert.deepEqual(
    stats.recent.map((r) => ({ appId: r.appId, label: r.label, model: r.model })),
    expectedTop50,
  );

  const expectedRecentKeys = [
    'appId',
    'cachedReadTokens',
    'createdAt',
    'durationMs',
    'inputTokens',
    'label',
    'model',
    'outputTokens',
    'sessionMode',
    'status',
    'totalTokens',
  ];
  for (const rec of stats.recent) {
    assert.deepEqual(Object.keys(rec).sort(), expectedRecentKeys);
    assert.equal(Number.isNaN(Date.parse(rec.createdAt)), false);
  }

  // Redaction: zero tokens and zero hashes anywhere in adminStats or list output
  const serialized = JSON.stringify(stats);
  for (const secret of [...allTokens, ...allHashes]) {
    assert.equal(serialized.includes(secret), false, 'credential material must never appear in adminStats');
  }

  // Existing list() contract unchanged
  const listed = store.list();
  assert.equal(listed.length, 5);
  for (const item of listed) {
    assert.deepEqual(Object.keys(item).sort(), ['appId', 'createdAt', 'label', 'revokedAt']);
  }
});

test('CLI interoperability with disabled apps and permanent CLI revocation', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'cli-interop');
  const store = openStore(dataDir);
  t.after(() => store.close());

  const created = runKeysCli(['create', 'CLI Managed'], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(created.status, 0, created.stderr);
  const cliApp = JSON.parse(created.stdout);

  assert.equal(store.authenticate(cliApp.token), cliApp.appId);
  assert.equal(store.setDisabled(cliApp.appId, true), true);
  assert.equal(store.authenticate(cliApp.token), null);

  // CLI list remains valid and redacted
  const listed = runKeysCli(['list'], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.includes(cliApp.token), false);
  assert.equal(listed.stdout.includes(sha256Hex(cliApp.token)), false);
  const listItems = JSON.parse(listed.stdout);
  assert.equal(listItems.length, 1);
  assert.deepEqual(Object.keys(listItems[0]).sort(), ['appId', 'createdAt', 'label', 'revokedAt']);

  // Re-enable from store works
  assert.equal(store.setDisabled(cliApp.appId, false), true);
  assert.equal(store.authenticate(cliApp.token), cliApp.appId);

  // Revoke via CLI is permanent and blocks subsequent setDisabled
  const revoked = runKeysCli(['revoke', cliApp.appId], { env: { AGY_GATEWAY_DATA: dataDir } });
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(store.active(cliApp.appId), false);
  assert.equal(store.authenticate(cliApp.token), null);
  assert.equal(store.setDisabled(cliApp.appId, false), false);
  assert.equal(store.setDisabled(cliApp.appId, true), false);
});

test('isValidSettings validates exact 5 integer fields and strict bounds', () => {
  assert.equal(typeof isValidSettings, 'function');

  const validMin = {
    maxQueue: 0,
    maxSessions: 1,
    idleMinutes: 1,
    timeoutSeconds: 5,
    waitSeconds: 1,
  };
  const validMax = {
    maxQueue: 64,
    maxSessions: 16,
    idleMinutes: 1440,
    timeoutSeconds: 1800,
    waitSeconds: 1800,
  };
  const nullProtoValid = Object.assign(Object.create(null), validMin);

  assert.equal(isValidSettings(validMin), true);
  assert.equal(isValidSettings(validMax), true);
  assert.equal(isValidSettings(nullProtoValid), true);

  const invalidCases = [
    null,
    undefined,
    'settings',
    123,
    true,
    [],
    new Date(),
    {},
    // Missing each field
    { maxSessions: 4, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 },
    { maxQueue: 8, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 },
    { maxQueue: 8, maxSessions: 4, timeoutSeconds: 300, waitSeconds: 120 },
    { maxQueue: 8, maxSessions: 4, idleMinutes: 30, waitSeconds: 120 },
    { maxQueue: 8, maxSessions: 4, idleMinutes: 30, timeoutSeconds: 300 },
    // Extra field
    { ...validMin, extra: 1 },
    { ...validMin, port: 8771 },
    JSON.parse('{"__proto__":{"x":1},"maxQueue":8,"maxSessions":4,"idleMinutes":30,"timeoutSeconds":300,"waitSeconds":120}'),
    // Inherited prototype fields only
    Object.create(validMin),
    // Out of bounds
    { ...validMin, maxQueue: -1 },
    { ...validMin, maxQueue: 65 },
    { ...validMin, maxSessions: 0 },
    { ...validMin, maxSessions: 17 },
    { ...validMin, idleMinutes: 0 },
    { ...validMin, idleMinutes: 1441 },
    { ...validMin, timeoutSeconds: 4 },
    { ...validMin, timeoutSeconds: 1801 },
    { ...validMin, waitSeconds: 0 },
    { ...validMin, waitSeconds: 1801 },
    // Non-integer types
    { ...validMin, maxQueue: 1.5 },
    { ...validMin, maxSessions: '4' },
    { ...validMin, idleMinutes: true },
    { ...validMin, timeoutSeconds: Number.NaN },
    { ...validMin, waitSeconds: Number.POSITIVE_INFINITY },
    { ...validMin, maxQueue: null },
    { ...validMin, maxQueue: undefined },
    { ...validMin, maxQueue: 8n },
  ];

  for (const invalid of invalidCases) {
    assert.equal(isValidSettings(invalid), false);
  }
});

test('loadSettings and saveSettings persist atomically to dedicated table and reject invalid writes', (t) => {
  const root = makeScratch(t);
  const dataDir = path.join(root, 'settings');
  const store = openStore(dataDir);
  t.after(() => store.close());

  assert.equal(store.loadSettings(), null);

  const first = {
    maxQueue: 8,
    maxSessions: 4,
    idleMinutes: 30,
    timeoutSeconds: 300,
    waitSeconds: 120,
  };
  store.saveSettings(first);
  const loaded1 = store.loadSettings();
  assert.deepEqual(loaded1, first);
  assert.equal(isValidSettings(loaded1), true);

  // Invalid saves throw and do NOT mutate persisted state
  for (const bad of [
    null,
    { ...first, extra: 99 },
    { ...first, maxQueue: 65 },
    { ...first, timeoutSeconds: 4 },
    { ...first, maxSessions: 2.5 },
    { maxQueue: 8, maxSessions: 4, idleMinutes: 30, timeoutSeconds: 300 },
  ]) {
    assert.throws(() => store.saveSettings(bad));
    assert.deepEqual(store.loadSettings(), first);
  }

  // Update atomically and verify persistence across reopen
  const updated = {
    maxQueue: 0,
    maxSessions: 16,
    idleMinutes: 1440,
    timeoutSeconds: 1800,
    waitSeconds: 1,
  };
  store.saveSettings(updated);
  assert.deepEqual(store.loadSettings(), updated);

  store.close();
  const reopened = openStore(dataDir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.loadSettings(), updated);

  // Verify dedicated table exists separately from apps/usage_records and DB stays 0600
  const dbPath = path.join(dataDir, 'gateway.db');
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => probe.close());
  const tables = probe
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
  const extraTables = tables.filter((name) => name !== 'apps' && name !== 'usage_records');
  assert.equal(extraTables.length, 1);
});
