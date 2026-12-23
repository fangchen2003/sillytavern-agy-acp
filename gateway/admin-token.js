// Run locally as the owner; never print credentials in gateway startup logs.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { openStore, resolveDataDir } from './store.js';

process.umask(0o077);
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== 'revoke')) {
  console.error('Usage: node gateway/admin-token.js [revoke]');
  process.exitCode = 1;
} else {
  const dir = resolveDataDir();
  openStore(dir).close(); // Create or verify the same private, owner-only directory.
  const file = path.join(dir, 'admin.sha256');
  if (args.length) {
    rmSync(file, { force: true });
  } else {
    const token = 'admin_' + randomBytes(32).toString('base64url');
    const digest = createHash('sha256').update(token).digest('hex');
    const temp = `${file}.${randomUUID()}`;
    writeFileSync(temp, digest, { mode: 0o600, flag: 'wx' });
    try {
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    console.log(token);
  }
}
