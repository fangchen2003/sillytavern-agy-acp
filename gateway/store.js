import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS apps (
        app_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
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
    `);
    tightenFileModes(dbPath);
  } catch (err) {
    db.close();
    throw err;
  }

  const stmtIssue = db.prepare(
    'INSERT INTO apps (app_id, label, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
  );
  const stmtRevoke = db.prepare(
    'UPDATE apps SET revoked_at = ? WHERE app_id = ? AND revoked_at IS NULL',
  );
  const stmtAppExists = db.prepare(
    'SELECT app_id AS appId FROM apps WHERE app_id = ?',
  );
  const stmtList = db.prepare(
    'SELECT app_id AS appId, label, revoked_at AS revokedAt, created_at AS createdAt FROM apps ORDER BY created_at ASC, rowid ASC',
  );
  const stmtAuth = db.prepare(
    'SELECT app_id AS appId, token_hash AS tokenHash, revoked_at AS revokedAt FROM apps WHERE token_hash = ?',
  );
  const stmtActive = db.prepare(
    'SELECT 1 AS ok FROM apps WHERE app_id = ? AND revoked_at IS NULL',
  );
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
      if (!row || row.revokedAt !== null) return null;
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

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
