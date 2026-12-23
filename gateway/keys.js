#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, resolveDataDir } from './store.js';

const USAGE = 'Usage: node gateway/keys.js create <label> | list | revoke <appId>';

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'create' && cmd !== 'list' && cmd !== 'revoke') return fail(USAGE);
  if (cmd === 'list' && rest.length !== 0) return fail(USAGE);
  if ((cmd === 'create' || cmd === 'revoke') && rest.length !== 1) return fail(USAGE);

  const store = openStore(resolveDataDir());
  try {
    if (cmd === 'create') {
      const { appId, token } = store.issue(rest[0]);
      const meta = store.list().find((item) => item.appId === appId);
      process.stdout.write(
        `${JSON.stringify({ appId, label: meta.label, createdAt: meta.createdAt, token })}\n`,
      );
      return;
    }
    if (cmd === 'list') {
      process.stdout.write(`${JSON.stringify(store.list())}\n`);
      return;
    }
    const appId = rest[0];
    if (!store.revoke(appId)) return fail('Unknown appId');
    const meta = store.list().find((item) => item.appId === appId);
    process.stdout.write(
      `${JSON.stringify({ appId, revoked: true, revokedAt: meta.revokedAt })}\n`,
    );
  } catch (err) {
    fail(err?.message || String(err));
  } finally {
    store.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
