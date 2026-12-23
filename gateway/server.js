import { once } from 'node:events';
import { createAdmin } from './admin.js';
import { createGatewayServer } from './http.js';
import { createRuntime } from './runtime.js';
import { openStore, resolveDataDir } from './store.js';

function setting(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} (expected ${min}..${max})`);
  }
  return value;
}

process.umask(0o077);
const port = setting('AGY_GATEWAY_PORT', 8771, 0, 65535);
const dataDir = resolveDataDir();
const options = {
  dataDir,
  agyPath: process.env.AGY_ACP_BIN || undefined,
  proxyUrl: process.env.AGY_ACP_PROXY || '',
  maxQueue: setting('AGY_GATEWAY_QUEUE', 8, 0, 64),
  maxSessions: setting('AGY_GATEWAY_SESSIONS', 4, 1, 16),
  idleMs: setting('AGY_GATEWAY_IDLE_MINUTES', 30, 1, 1440) * 60000,
  timeoutMs: setting('AGY_GATEWAY_TIMEOUT_SECONDS', 300, 5, 1800) * 1000,
  waitMs: setting('AGY_GATEWAY_WAIT_SECONDS', 120, 1, 1800) * 1000,
};
const store = openStore(dataDir);
const runtime = createRuntime({ ...options, store });
const saved = store.loadSettings();
if (saved) await runtime.configure(saved);
const server = createGatewayServer({
  admin: createAdmin({ store, runtime, dataDir }),
  authenticate: token => store.authenticate(token),
  usage: appId => store.usage(appId),
  models: runtime.models,
  quota: runtime.quota,
  generate: runtime.generate,
});
server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.listen(port, '127.0.0.1');
await once(server, 'listening');
console.log(`AGY personal gateway: http://127.0.0.1:${server.address().port}/v1`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const stopped = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await Promise.all([stopped, runtime.close()]);
  store.close();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
