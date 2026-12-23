import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isValidSettings } from './settings.js';
export { isValidSettings };

const TOKEN_PREFIX = 'agy-';
const TOKEN_RE = /^agy-[A-Za-z0-9_-]{43}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,47}$/;
const VALID_STATUSES = new Set(['ok', 'error', 'cancelled', 'timeout']);

export function resolveDataDir(dataDir) {
  if (dataDir !== undefined && dataDir !== null) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new TypeError('dataDir must be a non-empty string');
    }
    return path.resolve(dataDir.trim());
  }
  const envDir = process.env.AGY_GATEWAY_DATA?.trim();
  return path.resolve(envDir || '.agy-gateway');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeLabel(label) {
  if (typeof label !== 'string') throw new TypeError('Label must be a string');
  if (/[\x00-\x1f\x7f]/.test(label)) throw new RangeError('Label contains control characters');
  const clean = label.trim();
  if (clean.length < 1 || clean.length > 48 || !LABEL_RE.test(clean)) {
    throw new RangeError('Label must be 1-48 safe characters (letters, digits, space, ., _, -)');
  }
  return clean;
}

function normalizeShortText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, maxLen);
  return clean || null;
}

function parseNonNegInt(value) {
  if (typeof value === 'boolean' || value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.round(n), Number.MAX_SAFE_INTEGER);
}

function normInt(value) {
  return parseNonNegInt(value) ?? 0;
}

function tightenFileModes(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.chmodSync(dbPath + suffix, 0o600);
    } catch {}
  }
}

function isBusyError(err) {
  const msg = String(err?.message || '');
  return (
    err?.errcode === 5 ||
    err?.errcode === 6 ||
    /database is locked|database table is locked|SQLITE_BUSY/i.test(msg)
  );
}

function retryOnBusy(fn, attempts = 20) {
  const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyError(err) || i === attempts - 1) throw err;
      Atomics.wait(pauseBuf, 0, 0, Math.min(25 * (i + 1), 250));
    }
  }
}

function needsSchemaInit(db) {
  const appsCols = db.prepare('PRAGMA table_info(apps)').all();
  if (!appsCols.some((col) => col.name === 'disabled_at')) return true;
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
  );
  if (!tables.has('usage_records') || !tables.has('gateway_settings')) return true;
  const idx = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_records_app_id_id'",
  ).get();
  return !idx;
}

function initAndMigrateSchema(db) {
  if (!needsSchemaInit(db)) return;
  retryOnBusy(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS apps (
          app_id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          revoked_at TEXT,
          disabled_at TEXT
        );

        CREATE TABLE IF NOT EXISTS usage_records (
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

        CREATE INDEX IF NOT EXISTS idx_usage_records_app_id_id
          ON usage_records(app_id, id DESC);

        CREATE TABLE IF NOT EXISTS gateway_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          max_queue INTEGER NOT NULL CHECK (max_queue BETWEEN 0 AND 64),
          max_sessions INTEGER NOT NULL CHECK (max_sessions BETWEEN 1 AND 16),
          idle_minutes INTEGER NOT NULL CHECK (idle_minutes BETWEEN 1 AND 1440),
          timeout_seconds INTEGER NOT NULL CHECK (timeout_seconds BETWEEN 5 AND 1800),
          wait_seconds INTEGER NOT NULL CHECK (wait_seconds BETWEEN 1 AND 1800),
          updated_at TEXT NOT NULL
        );
      `);

      const appsCols = db.prepare('PRAGMA table_info(apps)').all();
      if (!appsCols.some((col) => col.name === 'disabled_at')) {
        db.exec('ALTER TABLE apps ADD COLUMN disabled_at TEXT');
      }

      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  });
}

export function openStore(dataDir) {
  const dir = resolveDataDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // An operator may accidentally supply a shared path. Never change its permissions.
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || (process.platform !== 'win32' &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) {
    throw new Error('AGY_GATEWAY_DATA must be a private, owned directory (0700)');
  }

  const dbPath = path.join(dir, 'gateway.db');
  const fd = fs.openSync(dbPath, 'a', 0o600);
  fs.closeSync(fd);
  fs.chmodSync(dbPath, 0o600);

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `);
    retryOnBusy(() => {
      const modeRow = db.prepare('PRAGMA journal_mode').get();
      if (String(modeRow?.journal_mode || '').toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL');
      }
    });
    initAndMigrateSchema(db);
    tightenFileModes(dbPath);
  } catch (err) {
    db.close();
    throw err;
  }

  const stmtIssue = db.prepare(
    'INSERT INTO apps (app_id, label, token_hash, created_at, revoked_at, disabled_at) VALUES (?, ?, ?, ?, NULL, NULL)',
  );
  const stmtRevoke = db.prepare(
    'UPDATE apps SET revoked_at = ? WHERE app_id = ? AND revoked_at IS NULL',
  );
  const stmtDisable = db.prepare(
    'UPDATE apps SET disabled_at = COALESCE(disabled_at, ?) WHERE app_id = ? AND revoked_at IS NULL',
  );
  const stmtEnable = db.prepare(
    'UPDATE apps SET disabled_at = NULL WHERE app_id = ? AND revoked_at IS NULL',
  );
  const stmtAppExists = db.prepare(
    'SELECT app_id AS appId FROM apps WHERE app_id = ?',
  );
  const stmtList = db.prepare(
    'SELECT app_id AS appId, label, revoked_at AS revokedAt, created_at AS createdAt FROM apps ORDER BY created_at ASC, rowid ASC',
  );
  const stmtAuth = db.prepare(
    'SELECT app_id AS appId, token_hash AS tokenHash, revoked_at AS revokedAt, disabled_at AS disabledAt FROM apps WHERE token_hash = ?',
  );
  const stmtActive = db.prepare(
    'SELECT 1 AS ok FROM apps WHERE app_id = ? AND revoked_at IS NULL AND disabled_at IS NULL',
  );
  const stmtAdminApps = db.prepare(`
    SELECT
      a.app_id AS appId,
      a.label AS label,
      a.created_at AS createdAt,
      a.revoked_at AS revokedAt,
      a.disabled_at AS disabledAt,
      COALESCE(u.requests, 0) AS requests,
      COALESCE(u.input_tokens, 0) AS inputTokens,
      COALESCE(u.output_tokens, 0) AS outputTokens,
      COALESCE(u.total_tokens, 0) AS totalTokens,
      COALESCE(u.cached_read_tokens, 0) AS cachedReadTokens
    FROM apps a
    LEFT JOIN (
      SELECT
        app_id,
        COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cached_read_tokens), 0) AS cached_read_tokens
      FROM usage_records
      GROUP BY app_id
    ) u ON u.app_id = a.app_id
    ORDER BY totalTokens DESC, requests DESC, a.created_at ASC, a.rowid ASC
  `);
  const stmtAdminRecent = db.prepare(`
    SELECT
      u.app_id AS appId,
      a.label AS label,
      u.created_at AS createdAt,
      u.status AS status,
      u.model AS model,
      u.session_mode AS sessionMode,
      u.duration_ms AS durationMs,
      u.total_tokens AS totalTokens,
      u.input_tokens AS inputTokens,
      u.output_tokens AS outputTokens,
      u.cached_read_tokens AS cachedReadTokens
    FROM usage_records u
    JOIN apps a ON a.app_id = u.app_id
    ORDER BY u.id DESC
    LIMIT 50
  `);
  const stmtLoadSettings = db.prepare(`
    SELECT
      max_queue AS maxQueue,
      max_sessions AS maxSessions,
      idle_minutes AS idleMinutes,
      timeout_seconds AS timeoutSeconds,
      wait_seconds AS waitSeconds
    FROM gateway_settings
    WHERE id = 1
  `);
  const stmtSaveSettings = db.prepare(`
    INSERT INTO gateway_settings (
      id, max_queue, max_sessions, idle_minutes, timeout_seconds, wait_seconds, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      max_queue = excluded.max_queue,
      max_sessions = excluded.max_sessions,
      idle_minutes = excluded.idle_minutes,
      timeout_seconds = excluded.timeout_seconds,
      wait_seconds = excluded.wait_seconds,
      updated_at = excluded.updated_at
  `);
  const stmtRecord = db.prepare(`
    INSERT INTO usage_records (
      app_id, created_at, model, session_mode, status,
      duration_ms, input_tokens, output_tokens, total_tokens, cached_read_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUsageTotals = db.prepare(`
    SELECT
      COUNT(*) AS requests,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(cached_read_tokens), 0) AS cachedReadTokens
    FROM usage_records
    WHERE app_id = ?
  `);
  const stmtUsageRecent = db.prepare(`
    SELECT
      created_at AS createdAt,
      status,
      model,
      session_mode AS sessionMode,
      duration_ms AS durationMs,
      input_tokens AS inputTokens,
      output_tokens AS outputTokens,
      total_tokens AS totalTokens,
      cached_read_tokens AS cachedReadTokens
    FROM usage_records
    WHERE app_id = ?
    ORDER BY id DESC
    LIMIT 20
  `);

  let closed = false;

  return {
    issue(label) {
      const cleanLabel = normalizeLabel(label);
      const appId = crypto.randomUUID();
      const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
      const tokenHash = sha256Hex(token);
      const createdAt = new Date().toISOString();
      stmtIssue.run(appId, cleanLabel, tokenHash, createdAt);
      tightenFileModes(dbPath);
      return { appId, token };
    },

    revoke(appId) {
      if (typeof appId !== 'string' || !appId) return false;
      const now = new Date().toISOString();
      stmtRevoke.run(now, appId);
      return Boolean(stmtAppExists.get(appId));
    },

    setDisabled(appId, disabled) {
      if (typeof disabled !== 'boolean') {
        throw new TypeError('disabled must be a boolean');
      }
      if (typeof appId !== 'string' || !appId) return false;
      const res = disabled
        ? stmtDisable.run(new Date().toISOString(), appId)
        : stmtEnable.run(appId);
      if (res.changes > 0) tightenFileModes(dbPath);
      return res.changes > 0;
    },

    list() {
      return stmtList.all().map((row) => ({
        appId: row.appId,
        label: row.label,
        revokedAt: row.revokedAt ?? null,
        createdAt: row.createdAt,
      }));
    },

    authenticate(rawToken) {
      if (typeof rawToken !== 'string' || !TOKEN_RE.test(rawToken)) return null;
      const digestHex = sha256Hex(rawToken);
      const row = stmtAuth.get(digestHex);
      if (!row || row.revokedAt !== null || row.disabledAt !== null) return null;
      const a = Buffer.from(row.tokenHash, 'hex');
      const b = Buffer.from(digestHex, 'hex');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      return row.appId;
    },

    active(appId) {
      if (typeof appId !== 'string' || !appId) return false;
      return Boolean(stmtActive.get(appId));
    },

    record(entry) {
      if (!entry || typeof entry !== 'object') {
        throw new TypeError('Usage entry must be an object');
      }
      const { appId, model, sessionMode, status, durationMs, usage } = entry;
      if (typeof appId !== 'string' || !appId || !stmtAppExists.get(appId)) {
        throw new RangeError('Unknown or invalid appId');
      }
      if (typeof status !== 'string' || !VALID_STATUSES.has(status)) {
        throw new RangeError('Invalid status: expected ok, error, cancelled, or timeout');
      }

      const u = usage && typeof usage === 'object' ? usage : null;
      const inputTokens = normInt(u?.inputTokens);
      const outputTokens = normInt(u?.outputTokens);
      const cachedReadTokens = normInt(u?.cachedReadTokens);
      const parsedTotal = parseNonNegInt(u?.totalTokens);
      const totalTokens =
        parsedTotal === null || (parsedTotal === 0 && inputTokens + outputTokens > 0)
          ? Math.min(inputTokens + outputTokens, Number.MAX_SAFE_INTEGER)
          : parsedTotal;

      stmtRecord.run(
        appId,
        new Date().toISOString(),
        normalizeShortText(model, 128),
        normalizeShortText(sessionMode, 32),
        status,
        normInt(durationMs),
        inputTokens,
        outputTokens,
        totalTokens,
        cachedReadTokens,
      );
    },

    usage(appId) {
      if (typeof appId !== 'string' || !appId) {
        return {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedReadTokens: 0,
          recent: [],
        };
      }
      const totals = stmtUsageTotals.get(appId);
      const recent = stmtUsageRecent.all(appId).map((row) => ({
        createdAt: row.createdAt,
        status: row.status,
        model: row.model ?? null,
        sessionMode: row.sessionMode ?? null,
        durationMs: normInt(row.durationMs),
        inputTokens: normInt(row.inputTokens),
        outputTokens: normInt(row.outputTokens),
        totalTokens: normInt(row.totalTokens),
        cachedReadTokens: normInt(row.cachedReadTokens),
      }));
      return {
        requests: normInt(totals?.requests),
        inputTokens: normInt(totals?.inputTokens),
        outputTokens: normInt(totals?.outputTokens),
        totalTokens: normInt(totals?.totalTokens),
        cachedReadTokens: normInt(totals?.cachedReadTokens),
        recent,
      };
    },

    adminStats() {
      db.exec('BEGIN');
      try {
        const apps = stmtAdminApps.all().map((row) => ({
          appId: row.appId,
          label: row.label,
          createdAt: row.createdAt,
          revokedAt: row.revokedAt ?? null,
          disabledAt: row.disabledAt ?? null,
          requests: normInt(row.requests),
          inputTokens: normInt(row.inputTokens),
          outputTokens: normInt(row.outputTokens),
          totalTokens: normInt(row.totalTokens),
          cachedReadTokens: normInt(row.cachedReadTokens),
        }));
        const recent = stmtAdminRecent.all().map((row) => ({
          appId: row.appId,
          label: row.label,
          createdAt: row.createdAt,
          status: row.status,
          model: row.model ?? null,
          sessionMode: row.sessionMode ?? null,
          durationMs: normInt(row.durationMs),
          totalTokens: normInt(row.totalTokens),
          inputTokens: normInt(row.inputTokens),
          outputTokens: normInt(row.outputTokens),
          cachedReadTokens: normInt(row.cachedReadTokens),
        }));
        db.exec('COMMIT');
        return { apps, recent };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    },

    loadSettings() {
      const row = stmtLoadSettings.get();
      if (!row) return null;
      return {
        maxQueue: Number(row.maxQueue),
        maxSessions: Number(row.maxSessions),
        idleMinutes: Number(row.idleMinutes),
        timeoutSeconds: Number(row.timeoutSeconds),
        waitSeconds: Number(row.waitSeconds),
      };
    },

    saveSettings(settings) {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new TypeError('Settings must be an object');
      }
      if (!isValidSettings(settings)) {
        throw new RangeError('Settings must contain exact valid integer fields');
      }
      const clean = {
        maxQueue: settings.maxQueue === 0 ? 0 : settings.maxQueue,
        maxSessions: settings.maxSessions,
        idleMinutes: settings.idleMinutes,
        timeoutSeconds: settings.timeoutSeconds,
        waitSeconds: settings.waitSeconds,
      };
      stmtSaveSettings.run(
        clean.maxQueue,
        clean.maxSessions,
        clean.idleMinutes,
        clean.timeoutSeconds,
        clean.waitSeconds,
        new Date().toISOString(),
      );
      tightenFileModes(dbPath);
      return clean;
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
