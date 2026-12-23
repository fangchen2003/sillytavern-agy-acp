import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { AcpClient, DEFAULT_AGY_PATH, fetchAgyModelsDetailed, fetchAgyQuota } from '../acp.js';
import { extractTextContent } from '../sessions.js';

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
  function drain() {
    if (active || !queue.length || shutdown.signal.aborted) return;
    const task = queue.shift();
    task.detach();
    active = execute(task.request).finally(() => {
      active = null;
      drain();
    }).then(task.resolve, task.reject);
  }

  function generate(request) {
    return new Promise((resolve, reject) => {
      if (shutdown.signal.aborted) return reject(failure(503, 'Shutting down'));
      if (request.signal.aborted) return reject(failure(499, 'Cancelled'));
      if (active && queue.length >= maxQueue) return reject(failure(429, 'Queue full'));
      const remove = error => {
        const index = queue.indexOf(task);
        if (index < 0) return;
        queue.splice(index, 1);
        task.detach();
        reject(error);
      };
      const cancel = () => remove(failure(499, 'Cancelled'));
      const timer = setTimeout(() => remove(failure(429, 'Queue wait expired')), waitMs);
      const task = {request, resolve, reject, detach() {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', cancel);
      }};
      request.signal.addEventListener('abort', cancel, {once:true});
      queue.push(task);
      drain();
    });
  }

  // Entries are removed while in use. The idle timer can only close parked clients.
  const stories = new Map();
  async function discard(key) {
    const item = stories.get(key);
    stories.delete(key);
    await item?.client.close();
  }
  const reaper = setInterval(() => {
    for (const [key,item] of stories) {
      if (Date.now() - item.at >= idleMs || !item.client.isAlive()) {
        discard(key).catch(() => console.warn('Failed to close idle ACP session'));
      }
    }
  }, Math.min(idleMs, 60000));
  reaper.unref();

  async function execute({appId, model, sessionMode, sessionId, messages, signal: inputSignal, onChunk}) {
    const ordered = messages.map(m => ({role:m.role, name:m.name || '', text:extractTextContent(m.content)}));
    const persistent = sessionMode === 'story';
    const key = persistent ? fingerprint([appId, model, sessionId]) : null;
    const start = Date.now();
    let client, result, retain = false, status = 'error', verifiedModel = null;
    const deadline = AbortSignal.timeout(timeoutMs);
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
      checkAccess();
      let delta = ordered;
      const old = stories.get(key);
      if (old) {
        if (old.client.isAlive() && Date.now() - old.at < idleMs && ordered.length > old.length &&
            fingerprint(ordered.slice(0,old.length)) === old.digest) {
          client = old.client;
          stories.delete(key);
          delta = ordered.slice(old.length);
        } else await discard(key);
      }
      if (!client) {
        if (persistent && stories.size >= maxSessions) await discard(stories.keys().next().value);
        checkAccess();
        const id = randomUUID();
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
      result = await client.prompt(render(delta), {onChunk,signal,timeoutMs,includeThoughts:false});
      signal.throwIfAborted();
      if (result.timedOut) throw failure(504, 'Generation timed out');
      if (result.aborted || result.stopReason === 'cancelled') throw failure(502, 'Generation cancelled');
      if (!result.text?.trim()) throw failure(502, 'AGY returned no text');
      const completed = (!result.stopReason || result.stopReason === 'end_turn') && result.finishReason !== 'length';
      if (persistent && completed && store.active(appId)) {
        const complete = [...ordered,{role:'assistant',name:'',text:result.text}];
        stories.set(key, {client, at:Date.now(), length:complete.length, digest:fingerprint(complete)});
        retain = true;
      }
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

  async function close() {
    clearInterval(reaper);
    shutdown.abort();
    for (const task of queue.splice(0)) {
      task.detach();
      task.reject(failure(503, 'Shutting down'));
    }
    await active;
    await Promise.allSettled([...stories.keys()].map(discard));
  }
  return {generate, models, quota, close};
}
