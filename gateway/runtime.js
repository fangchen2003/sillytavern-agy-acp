import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { AcpClient, DEFAULT_AGY_PATH, fetchAgyModelsDetailed, fetchAgyQuota } from '../acp.js';
import { extractTextContent } from '../sessions.js';
import { isValidSettings } from './settings.js';

function failure(statusCode, publicMessage) {
  return Object.assign(new Error(publicMessage), {
    statusCode, publicMessage, ...(statusCode === 429 ? { retryAfter: 5 } : {}),
  });
}

// Only retain the digest of the exact transcript through the previous reply.
function fingerprint(messages) {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
}

function render(messages) {
  if (messages.length === 1 && messages[0].role === 'user' && !messages[0].name) return messages[0].text;
  return messages.map(m => `[${m.role}${m.name ? ' ' + m.name : ''}]\n${m.text}`).join('\n\n');
}

// Coalesce concurrent discovery calls. Do not pass fallback catalog or raw CLI errors to clients.
function cached(load, ttl) {
  let pending, value, until = 0;
  return async () => {
    if (Date.now() < until) return value;
    pending ??= load().then(data => {
      value = data;
      until = Date.now() + ttl;
      return data;
    }).finally(() => { pending = null; });
    return pending;
  };
}

export function createRuntime({
  store, dataDir, agyPath = DEFAULT_AGY_PATH, proxyUrl = '',
  maxSessions = 4, idleMs = 1800000, timeoutMs = 300000, maxQueue = 8, waitMs = 120000,
  makeClient = options => new AcpClient(options),
  fetchModels = () => fetchAgyModelsDetailed(agyPath, undefined, proxyUrl),
  fetchQuota = () => fetchAgyQuota(agyPath, undefined, proxyUrl),
}) {
  let curMaxQueue = maxQueue;
  let curMaxSessions = maxSessions;
  let curIdleMs = idleMs;
  let curTimeoutMs = timeoutMs;
  let curWaitMs = waitMs;
  let currentSettings = {
    maxQueue,
    maxSessions,
    idleMinutes: Math.max(1, Math.round(idleMs / 60000)),
    timeoutSeconds: Math.max(5, Math.round(timeoutMs / 1000)),
    waitSeconds: Math.max(1, Math.round(waitMs / 1000)),
  };

  const models = cached(async () => {
    const catalog = await fetchModels();
    if (!catalog.ok) throw failure(503, 'Model list unavailable');
    return catalog.models;
  }, 60000);
  const quota = cached(async () => {
    const snapshot = await fetchQuota();
    if (!snapshot.ok || !snapshot.groups.length) throw failure(503, 'Quota unavailable');
    return { fetchedAt: snapshot.fetchedAt, groups: snapshot.groups.map(({name, buckets}) => ({
      name, buckets: buckets.map(({id, name, window, remainingPercent, resetTime}) =>
        ({id, name, window, remainingPercent, resetTime})),
    })) };
  }, 300000);

  const shutdown = new AbortController();
  const queue = [];
  let active;
  let activeInfo = null;
  function drain() {
    if (active || !queue.length || shutdown.signal.aborted) return;
    const task = queue.shift();
    task.detach();
    const start = Date.now();
    const info = {
      appId: task.request.appId,
      model: null,
      sessionMode: task.request.sessionMode,
      startedAt: new Date(start).toISOString(),
    };
    activeInfo = info;
    active = execute(task.request, start, info).finally(() => {
      active = null;
      if (activeInfo === info) activeInfo = null;
      drain();
    }).then(task.resolve, task.reject);
  }

  function generate(request) {
    return new Promise((resolve, reject) => {
      if (shutdown.signal.aborted) return reject(failure(503, 'Shutting down'));
      if (request.signal.aborted) return reject(failure(499, 'Cancelled'));
      if (active && queue.length >= curMaxQueue) return reject(failure(429, 'Queue full'));
      const remove = error => {
        const index = queue.indexOf(task);
        if (index < 0) return;
        queue.splice(index, 1);
        task.detach();
        reject(error);
      };
      const cancel = () => remove(failure(499, 'Cancelled'));
      const timer = setTimeout(() => remove(failure(429, 'Queue wait expired')), curWaitMs);
      const task = {
        request,
        queuedAt: new Date().toISOString(),
        resolve,
        reject,
        detach() {
          clearTimeout(timer);
          request.signal.removeEventListener('abort', cancel);
        },
      };
      request.signal.addEventListener('abort', cancel, {once:true});
      queue.push(task);
      drain();
    });
  }

  // Entries are removed while in use. The idle timer can only close parked clients.
  const stories = new Map();
  async function closeItems(items) {
    if (!items.length) return;
    await Promise.allSettled(items.map(item => item.client.close()));
  }
  async function discard(key) {
    const item = stories.get(key);
    stories.delete(key);
    await item?.client.close();
  }
  function takeEvicted(limit) {
    const evicted = [];
    const now = Date.now();
    for (const [key, item] of stories) {
      if (now - item.at >= curIdleMs || !item.client.isAlive()) {
        stories.delete(key);
        evicted.push(item);
      }
    }
    while (stories.size > limit) {
      const oldestKey = stories.keys().next().value;
      const item = stories.get(oldestKey);
      stories.delete(oldestKey);
      if (item) evicted.push(item);
    }
    return evicted;
  }

  let reaper;
  let reaperIntervalMs = 0;
  function startReaper() {
    if (shutdown.signal.aborted) return;
    const nextIntervalMs = Math.min(curIdleMs, 60000);
    if (reaper && reaperIntervalMs === nextIntervalMs) return;
    clearInterval(reaper);
    reaperIntervalMs = nextIntervalMs;
    reaper = setInterval(() => {
      const now = Date.now();
      for (const [key, item] of stories) {
        if (now - item.at >= curIdleMs || !item.client.isAlive()) {
          discard(key).catch(() => console.warn('Failed to close idle ACP session'));
        }
      }
    }, reaperIntervalMs);
    reaper.unref();
  }
  startReaper();

  async function execute({appId, model, sessionMode, sessionId, messages, signal: inputSignal, onChunk}, start, info) {
    const ordered = messages.map(m => ({role:m.role, name:m.name || '', text:extractTextContent(m.content)}));
    const persistent = sessionMode === 'story';
    const key = persistent ? fingerprint([appId, model, sessionId]) : null;
    const runTimeoutMs = curTimeoutMs;
    let client, result, retain = false, status = 'error', verifiedModel = null;
    let sessionOpaqueId = null, priorTurns = 0;
    const deadline = AbortSignal.timeout(runTimeoutMs);
    const signal = AbortSignal.any([inputSignal, shutdown.signal, deadline]);
    let closing;
    const closeClient = () => (closing ??= client.close());
    function checkAccess() {
      signal.throwIfAborted();
      if (!store.active(appId)) throw failure(401, 'Key revoked');
    }
    try {
      checkAccess();
      if (!(await models()).includes(model)) throw failure(404, 'Unknown model');
      verifiedModel = model;
      info.model = verifiedModel;
      checkAccess();
      let delta = ordered;
      const old = stories.get(key);
      if (old) {
        if (old.client.isAlive() && Date.now() - old.at < curIdleMs && ordered.length > old.length &&
            fingerprint(ordered.slice(0,old.length)) === old.digest) {
          client = old.client;
          sessionOpaqueId = old.id;
          priorTurns = old.turns;
          stories.delete(key);
          delta = ordered.slice(old.length);
        } else await discard(key);
      }
      if (!client) {
        if (persistent) {
          const evicted = takeEvicted(Math.max(0, curMaxSessions - 1));
          await closeItems(evicted);
        }
        checkAccess();
        const id = randomUUID();
        if (persistent) sessionOpaqueId = randomUUID();
        client = makeClient({agyPath, cwd:path.join(dataDir,'workspaces',id), chatKey:id,
          useSandbox:true, includeThoughts:false, proxyUrl});
        signal.addEventListener('abort', closeClient, {once:true});
        await client.start();
        checkAccess();
        await client.newSession();
        checkAccess();
        await client.setModel(model);
        signal.removeEventListener('abort', closeClient);
        if (client.currentModel !== model) throw failure(502, 'Unable to select requested model');
      }
      checkAccess();
      result = await client.prompt(render(delta), {onChunk, signal, timeoutMs: runTimeoutMs, includeThoughts: false});
      signal.throwIfAborted();
      if (result.timedOut) throw failure(504, 'Generation timed out');
      if (result.aborted || result.stopReason === 'cancelled') throw failure(502, 'Generation cancelled');
      if (!result.text?.trim()) throw failure(502, 'AGY returned no text');
      const completed = (!result.stopReason || result.stopReason === 'end_turn') && result.finishReason !== 'length';
      let evictedOnPark = [];
      if (persistent && completed && store.active(appId) && !shutdown.signal.aborted) {
        const complete = [...ordered,{role:'assistant',name:'',text:result.text}];
        stories.delete(key);
        stories.set(key, {
          id: sessionOpaqueId,
          appId,
          model: verifiedModel,
          client,
          at: Date.now(),
          length: complete.length,
          digest: fingerprint(complete),
          turns: priorTurns + 1,
        });
        retain = true;
        evictedOnPark = takeEvicted(curMaxSessions);
      }
      await closeItems(evictedOnPark);
      status = 'ok';
      return result;
    } catch (error) {
      if (deadline.aborted || error?.statusCode === 504) {
        status = 'timeout';
        throw failure(504, 'Generation timed out');
      }
      if (signal.aborted) {
        status = 'cancelled';
        throw failure(499, 'Cancelled');
      }
      if (error?.publicMessage) throw error;
      throw failure(502, 'AGY request failed');
    } finally {
      signal.removeEventListener('abort', closeClient);
      if (client && !retain) await closeClient();
      store.record({
        appId, model: verifiedModel, sessionMode, status, durationMs: Date.now() - start, usage: result?.usage,
      });
    }
  }

  function snapshot() {
    return {
      active: activeInfo ? { ...activeInfo } : null,
      queue: queue.map(({ request, queuedAt }) => ({
        appId: request.appId,
        sessionMode: request.sessionMode,
        queuedAt,
      })),
      sessions: [...stories.values()].map(({ id, appId, model, at, turns }) => ({
        id,
        appId,
        model,
        lastUsedAt: new Date(at).toISOString(),
        turns,
      })),
      settings: { ...currentSettings },
    };
  }

  async function closeSession(id) {
    if (typeof id !== 'string' || !id) return false;
    for (const [key, item] of stories) {
      if (item.id === id) {
        stories.delete(key);
        await item.client.close();
        return true;
      }
    }
    return false;
  }

  async function closeApp(appId) {
    if (typeof appId !== 'string' || !appId) return 0;
    const evicted = [];
    for (const [key, item] of stories) {
      if (item.appId === appId) {
        stories.delete(key);
        evicted.push(item);
      }
    }
    await closeItems(evicted);
    return evicted.length;
  }

  async function configure(nextSettings) {
    if (!isValidSettings(nextSettings)) throw new RangeError('Invalid gateway settings');
    const validated = { ...nextSettings };
    curMaxQueue = validated.maxQueue;
    curMaxSessions = validated.maxSessions;
    curIdleMs = validated.idleMinutes * 60000;
    curTimeoutMs = validated.timeoutSeconds * 1000;
    curWaitMs = validated.waitSeconds * 1000;
    currentSettings = validated;
    startReaper();
    const evicted = takeEvicted(curMaxSessions);
    await closeItems(evicted);
    return { ...currentSettings };
  }

  async function close() {
    clearInterval(reaper);
    reaper = null;
    shutdown.abort();
    for (const task of queue.splice(0)) {
      task.detach();
      task.reject(failure(503, 'Shutting down'));
    }
    await active;
    await Promise.allSettled([...stories.keys()].map(discard));
  }
  return {generate, models, quota, close, snapshot, closeSession, closeApp, configure};
}
