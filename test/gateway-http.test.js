import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createGatewayServer } from '../gateway/http.js';

function createDefaultHandlers(overrides = {}) {
  const calls = {
    authenticate: [],
    models: 0,
    usage: [],
    quota: 0,
    generate: [],
  };

  const handlers = {
    authenticate: async (rawToken) => {
      calls.authenticate.push(rawToken);
      if (rawToken === 'valid-token') return 'app_alpha_01';
      if (rawToken === 'other-token') return 'app_beta_02';
      return null;
    },
    models: async () => {
      calls.models += 1;
      return ['gemini-2.5-pro', 'claude-sonnet-4'];
    },
    usage: async (appId) => {
      calls.usage.push(appId);
      return { appId, requests: 3, tokens: 1200 };
    },
    quota: async () => {
      calls.quota += 1;
      return { remainingPercent: 80, groups: [{ id: 'default', remaining: 80 }] };
    },
    generate: async (params) => {
      calls.generate.push(params);
      if (typeof params.onChunk === 'function') {
        params.onChunk('Hello ');
        params.onChunk('world');
      }
      return {
        text: 'Hello world',
        finishReason: 'stop',
        usage: {
          inputTokens: 12,
          outputTokens: 5,
          totalTokens: 17,
          cachedReadTokens: 4,
        },
      };
    },
    ...overrides,
  };

  return { handlers, calls };
}

async function startServer(t, overrides = {}, serverOptions = {}) {
  const { handlers, calls } = createDefaultHandlers(overrides);
  const server = createGatewayServer({ ...handlers, ...serverOptions });
  assert.equal(server.listening, false, 'createGatewayServer must return an unbound http.Server');

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, baseUrl, port, calls };
}

function authHeaders(token = 'valid-token', extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function rawRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function parseSseFrames(rawText) {
  const lines = rawText.split('\n');
  const comments = [];
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith(':')) {
      comments.push(line);
    } else if (line.startsWith('data: ')) {
      dataLines.push(line.slice('data: '.length));
    }
  }
  return { comments, dataLines };
}

function assertNoCorsHeaders(headers) {
  const keys = headers instanceof Headers
    ? [...headers.keys()]
    : Object.keys(headers);
  for (const key of keys) {
    assert.ok(
      !key.toLowerCase().startsWith('access-control-'),
      `Unexpected CORS header: ${key}`,
    );
  }
}

test('createGatewayServer returns an unbound node:http Server', () => {
  const { handlers } = createDefaultHandlers();
  const server = createGatewayServer(handlers);
  assert.ok(server instanceof http.Server);
  assert.equal(server.listening, false);
});

test('GET /health is public, minimal {ok:true}, no auth, no CORS', async (t) => {
  const { baseUrl, calls } = await startServer(t);
  const res = await fetch(`${baseUrl}/health`, {
    headers: { Origin: 'https://example.com' },
  });
  assert.equal(res.status, 200);
  assertNoCorsHeaders(res.headers);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(calls.authenticate.length, 0);
});

test('strict Authorization Bearer enforcement; rejects ambient auth, malformed headers, dashboard, and CORS', async (t) => {
  const { baseUrl, port, calls } = await startServer(t);

  // Ambient / malformed auth headers must fail 401 without calling authenticate
  const badAuthCases = [
    { path: '/v1/models', headers: {} },
    { path: '/v1/models?api_key=valid-token', headers: {} },
    { path: '/v1/models', headers: { 'X-API-Key': 'valid-token' } },
    { path: '/v1/models', headers: { Cookie: 'session=valid-token' } },
    { path: '/v1/models', headers: { Authorization: 'Basic dmFsaWQtdG9rZW4=' } },
    { path: '/v1/models', headers: { Authorization: 'bearer valid-token' } },
    { path: '/v1/models', headers: { Authorization: 'Bearer' } },
    { path: '/v1/models', headers: { Authorization: 'Bearer   ' } },
    { path: '/v1/models', headers: { Authorization: 'Bearer  valid-token' } },
    { path: '/v1/models', headers: { Authorization: 'Bearer valid-token extra' } },
    { path: '/v1/usage', headers: {} },
    { path: '/v1/quota', headers: {} },
    { path: '/', headers: {} },
    { path: '/dashboard', headers: {} },
    { path: '/v1/chat/completions', method: 'OPTIONS', headers: { Origin: 'https://example.com' } },
  ];

  for (const tc of badAuthCases) {
    const res = await rawRequest({ port, method: tc.method || 'GET', path: tc.path, headers: tc.headers });
    assert.equal(res.statusCode, 401, `Expected 401 for ${tc.method || 'GET'} ${tc.path} (${JSON.stringify(tc.headers)})`);
    assertNoCorsHeaders(res.headers);
  }
  assert.equal(calls.authenticate.length, 0);

  // Duplicate Authorization headers must be rejected 401
  const dupRes = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/v1/models',
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    });
    req.setHeader('Authorization', ['Bearer valid-token', 'Bearer other-token']);
    req.on('error', reject);
    req.end();
  });
  assert.equal(dupRes.statusCode, 401);

  // Unknown token calls authenticate and gets 401
  const wrongToken = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: 'Bearer wrong-token', Origin: 'https://example.com' },
  });
  assert.equal(wrongToken.status, 401);
  assertNoCorsHeaders(wrongToken.headers);
  assert.deepEqual(calls.authenticate, ['wrong-token']);

  // Dashboard / unknown routes remain 404 even when authenticated; OPTIONS returns 405 without CORS
  for (const unknownPath of ['/', '/dashboard', '/ui', '/api/status', '/v1/unknown']) {
    const res = await fetch(`${baseUrl}${unknownPath}`, {
      headers: { Authorization: 'Bearer valid-token', Origin: 'https://example.com' },
    });
    assert.equal(res.status, 404, `Expected 404 for ${unknownPath}`);
    assertNoCorsHeaders(res.headers);
  }

  const optRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: { Authorization: 'Bearer valid-token', Origin: 'https://example.com' },
  });
  assert.equal(optRes.status, 405);
  assertNoCorsHeaders(optRes.headers);
});

test('authenticate returning empty/whitespace/non-string appId is rejected with 401', async (t) => {
  for (const badAppId of ['', '   ', null, undefined, 123, {}]) {
    const { baseUrl } = await startServer(t, {
      authenticate: async () => badAppId,
    });
    const res = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: 'Bearer some-token' },
    });
    assert.equal(res.status, 401, `Expected 401 for appId=${JSON.stringify(badAppId)}`);
  }
});

test('401 happens BEFORE reading request body (unended stream and oversized body)', async (t) => {
  const { port, calls } = await startServer(t, {}, { maxBodyBytes: 64 });

  // 1. Unended request body stream: server must reply 401 immediately without waiting for req.end()
  const status1 = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'Transfer-Encoding': 'chunked' },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        req.destroy();
        resolve(res.statusCode);
      });
    });
    req.on('error', () => {
      // ignore ECONNRESET after response received
    });
    // Flush headers without ending body
    req.flushHeaders();
    setTimeout(() => reject(new Error('Timed out waiting for 401 before body read')), 2000).unref();
  });
  assert.equal(status1, 401);

  // 2. Oversized Content-Length without valid auth must still return 401, not 413
  const res2 = await rawRequest({
    port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      Authorization: 'Bearer invalid-token',
      'Content-Type': 'application/json',
      'Content-Length': String(1024),
    },
    body: 'x'.repeat(1024),
  });
  assert.equal(res2.statusCode, 401);
  assert.equal(calls.generate.length, 0);
});

test('GET /v1/models and mode-prefixed models routes return OpenAI list with X-AGY-Session-Mode', async (t) => {
  const { baseUrl, calls } = await startServer(t);
  const cases = [
    ['/v1/models', 'stateless'],
    ['/story/v1/models', 'story'],
    ['/stateless/v1/models', 'stateless'],
    ['/background/v1/models', 'background'],
  ];

  for (const [route, expectedMode] of cases) {
    const res = await fetch(`${baseUrl}${route}`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assert.equal(res.status, 200, `Expected 200 for ${route}`);
    assert.equal(res.headers.get('x-agy-session-mode'), expectedMode);
    assertNoCorsHeaders(res.headers);
    const json = await res.json();
    assert.equal(json.object, 'list');
    assert.deepEqual(json.data.map((m) => m.id), ['gemini-2.5-pro', 'claude-sonnet-4']);
    for (const item of json.data) {
      assert.equal(item.object, 'model');
    }
  }
  assert.equal(calls.models, 4);
});

test('GET /v1/usage passes opaque appId and GET /v1/quota calls quota()', async (t) => {
  const { baseUrl, calls } = await startServer(t);

  const usageRes = await fetch(`${baseUrl}/v1/usage`, {
    headers: { Authorization: 'Bearer other-token' },
  });
  assert.equal(usageRes.status, 200);
  assert.deepEqual(await usageRes.json(), { appId: 'app_beta_02', requests: 3, tokens: 1200 });
  assert.deepEqual(calls.usage, ['app_beta_02']);

  const quotaRes = await fetch(`${baseUrl}/v1/quota`, {
    headers: { Authorization: 'Bearer valid-token' },
  });
  assert.equal(quotaRes.status, 200);
  assert.deepEqual(await quotaRes.json(), {
    remainingPercent: 80,
    groups: [{ id: 'default', remaining: 80 }],
  });
  assert.equal(calls.quota, 1);
});

test('session modes: default stateless, overrides, route variants, conflicts, unknowns, and story agy_session_id', async (t) => {
  const { baseUrl, calls } = await startServer(t);
  const basePayload = {
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: 'Hi' }],
  };

  // Default /v1/chat/completions -> stateless, no sessionId
  const rDefault = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(basePayload),
  });
  assert.equal(rDefault.status, 200);
  assert.equal(rDefault.headers.get('x-agy-session-mode'), 'stateless');
  assert.equal(calls.generate.at(-1).sessionMode, 'stateless');
  assert.equal(calls.generate.at(-1).sessionId, undefined);
  assert.equal('sessionId' in calls.generate.at(-1), false);

  // Body override to background
  const rBgOverride = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ ...basePayload, agy_session_mode: 'background' }),
  });
  assert.equal(rBgOverride.status, 200);
  assert.equal(rBgOverride.headers.get('x-agy-session-mode'), 'background');
  assert.equal(calls.generate.at(-1).sessionMode, 'background');
  assert.equal(calls.generate.at(-1).sessionId, undefined);

  // Route /stateless/v1/chat/completions with matching body mode
  const rStatelessRoute = await fetch(`${baseUrl}/stateless/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ ...basePayload, agy_session_mode: 'stateless', agy_session_id: 'ignored.id' }),
  });
  assert.equal(rStatelessRoute.status, 200);
  assert.equal(rStatelessRoute.headers.get('x-agy-session-mode'), 'stateless');
  assert.equal(calls.generate.at(-1).sessionMode, 'stateless');
  assert.equal(calls.generate.at(-1).sessionId, undefined);

  // Route /background/v1/chat/completions
  const rBgRoute = await fetch(`${baseUrl}/background/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(basePayload),
  });
  assert.equal(rBgRoute.status, 200);
  assert.equal(rBgRoute.headers.get('x-agy-session-mode'), 'background');
  assert.equal(calls.generate.at(-1).sessionMode, 'background');
  assert.equal(calls.generate.at(-1).sessionId, undefined);

  // Story mode with valid agy_session_id (including max 128 chars and .:_- chars)
  const maxSessionId = 'A9.:_-' + 'x'.repeat(122);
  assert.equal(maxSessionId.length, 128);
  const rStory = await fetch(`${baseUrl}/story/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ ...basePayload, agy_session_id: maxSessionId }),
  });
  assert.equal(rStory.status, 200);
  assert.equal(rStory.headers.get('x-agy-session-mode'), 'story');
  assert.equal(calls.generate.at(-1).sessionMode, 'story');
  assert.equal(calls.generate.at(-1).sessionId, maxSessionId);

  // Default route overridden to story with explicit agy_session_id
  const rStoryOverride = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ ...basePayload, agy_session_mode: 'story', agy_session_id: 'chat:1_a-b.2' }),
  });
  assert.equal(rStoryOverride.status, 200);
  assert.equal(rStoryOverride.headers.get('x-agy-session-mode'), 'story');
  assert.equal(calls.generate.at(-1).sessionMode, 'story');
  assert.equal(calls.generate.at(-1).sessionId, 'chat:1_a-b.2');

  const countBeforeRejections = calls.generate.length;

  // Reject conflicts, unknowns, and missing/invalid story agy_session_id
  const invalidCases = [
    ['/background/v1/chat/completions', { ...basePayload, agy_session_mode: 'story', agy_session_id: 's1' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_mode: 'stateless', agy_session_id: 's1' }],
    ['/stateless/v1/chat/completions', { ...basePayload, agy_session_mode: 'background' }],
    ['/v1/chat/completions', { ...basePayload, agy_session_mode: 'unknown' }],
    ['/v1/chat/completions', { ...basePayload, agy_session_mode: '' }],
    ['/v1/chat/completions', { ...basePayload, agy_session_mode: 42 }],
    ['/v1/chat/completions', { ...basePayload, agy_session_mode: null }],
    ['/story/v1/chat/completions', { ...basePayload }],
    ['/v1/chat/completions', { ...basePayload, agy_session_mode: 'story' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: '' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: 'a'.repeat(129) }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: 'bad/slash' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: 'bad space' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: '中文id' }],
    ['/story/v1/chat/completions', { ...basePayload, agy_session_id: 12345 }],
  ];

  for (const [route, payload] of invalidCases) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, `Expected 400 for ${route} ${JSON.stringify(payload)}`);
    const errBody = await res.json();
    assert.ok(errBody.error && typeof errBody.error.message === 'string');
  }

  assert.equal(calls.generate.length, countBeforeRejections);
});

test('strict validation rejects invalid model/messages/images/tools/n>1/multi-output/stream; preserves messages & ignores sampling knobs', async (t) => {
  const { baseUrl, calls } = await startServer(t);

  const validMessages = [
    { role: 'system', content: 'You are concise.' },
    { role: 'developer', content: [{ type: 'text', text: 'Follow rules.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Part 1 ' }, { type: 'text', text: 'Part 2' }] },
    { role: 'assistant', content: 'Previous reply' },
    { role: 'user', content: 'Continue' },
  ];

  // Valid request with conventional sampling knobs (best-effort ignored)
  const okRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      model: 'm'.repeat(128),
      messages: validMessages,
      n: 1,
      modalities: ['text'],
      stream: false,
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 512,
      max_completion_tokens: 512,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      stop: ['END'],
      seed: 42,
      user: 'end-user-1',
    }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(calls.generate.length, 1);
  assert.equal(calls.generate[0].appId, 'app_alpha_01');
  assert.equal(calls.generate[0].model, 'm'.repeat(128));
  assert.deepEqual(calls.generate[0].messages, validMessages);

  const invalidPayloads = [
    // model validation
    { messages: [{ role: 'user', content: 'hi' }] },
    { model: '', messages: [{ role: 'user', content: 'hi' }] },
    { model: '   ', messages: [{ role: 'user', content: 'hi' }] },
    { model: 'a'.repeat(129), messages: [{ role: 'user', content: 'hi' }] },
    { model: 123, messages: [{ role: 'user', content: 'hi' }] },
    // messages validation
    { model: 'm', messages: [] },
    { model: 'm', messages: 'not-an-array' },
    { model: 'm', messages: [null] },
    { model: 'm', messages: [{ role: 'tool', content: 'result' }] },
    { model: 'm', messages: [{ role: 'function', content: 'result' }] },
    { model: 'm', messages: [{ role: 'admin', content: 'hi' }] },
    { model: 'm', messages: [{ role: 'user', content: null }] },
    { model: 'm', messages: [{ role: 'user', content: 123 }] },
    { model: 'm', messages: [{ role: 'user', content: [] }] },
    // images / multimodal parts
    {
      model: 'm',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      }],
    },
    {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }],
    },
    {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA==' } }] }],
    },
    {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', image_url: 'https://x' }] }],
    },
    {
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 123 }] }],
    },
    // tools / function calling
    {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
    },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [] },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], tool_choice: 'auto' },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], functions: [{ name: 'f' }] },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], function_call: 'auto' },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], parallel_tool_calls: true },
    {
      model: 'm',
      messages: [{
        role: 'assistant',
        content: 'calling tool',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
      }],
    },
    {
      model: 'm',
      messages: [{ role: 'assistant', content: 'hi', function_call: { name: 'f', arguments: '{}' } }],
    },
    // n > 1 and multi-output
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 2 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 0 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], n: '1' },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], best_of: 2 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], modalities: ['text', 'audio'] },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], modalities: ['image'] },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], audio: { voice: 'alloy', format: 'wav' } },
    // stream & stream_options validation
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: 'true' },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: 1 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: 'yes' },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: [] },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: 'true' } },
  ];

  for (const payload of invalidPayloads) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(payload)}`);
  }

  // Malformed JSON and non-object JSON
  for (const rawBody of ['', '{not-json', 'null', '[]', '"hello"', '123']) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: rawBody,
    });
    assert.equal(res.status, 400, `Expected 400 for rawBody: ${rawBody}`);
  }

  assert.equal(calls.generate.length, 1, 'generate must not be called on rejected requests');
});

test('non-streaming chat completion returns proper OpenAI JSON, no fabricated content, no reasoning', async (t) => {
  const { baseUrl, calls } = await startServer(t, {
    generate: async (params) => {
      calls.generate.push(params);
      if (params.messages[0].content === 'empty') {
        return {
          text: '',
          finishReason: 'stop',
          reasoning: 'secret thoughts must not appear',
          usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5, cachedReadTokens: 2 },
        };
      }
      return {
        text: 'Clean answer.',
        finishReason: 'length',
        reasoning: 'internal reasoning must not leak',
        thoughts: 'also must not leak',
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28, cachedReadTokens: 10 },
      };
    },
  });

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-agy-session-mode'), 'stateless');
  const json = await res.json();
  assert.match(json.id, /^chatcmpl-/);
  assert.equal(json.object, 'chat.completion');
  assert.equal(typeof json.created, 'number');
  assert.equal(json.model, 'gemini-2.5-pro');
  assert.equal(json.choices.length, 1);
  assert.deepEqual(json.choices[0], {
    index: 0,
    message: { role: 'assistant', content: 'Clean answer.' },
    finish_reason: 'length',
  });
  assert.deepEqual(json.usage, {
    prompt_tokens: 20,
    completion_tokens: 8,
    total_tokens: 28,
    prompt_tokens_details: { cached_tokens: 10 },
  });
  assert.equal('reasoning' in json.choices[0].message, false);
  assert.equal('reasoning_content' in json.choices[0].message, false);
  assert.doesNotMatch(JSON.stringify(json), /internal reasoning|must not leak/);

  // Empty output must not fabricate content
  const emptyRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'empty' }] }),
  });
  assert.equal(emptyRes.status, 200);
  const emptyJson = await emptyRes.json();
  assert.equal(emptyJson.choices[0].message.content, '');
  assert.doesNotMatch(JSON.stringify(emptyJson), /secret thoughts/);
});

test('streaming SSE sends live chunks, role/finish, keepalive comments after start, optional usage, and [DONE]', async (t) => {
  let releaseSecondChunk;
  const firstChunkReceivedByClient = new Promise((resolve) => {
    releaseSecondChunk = resolve;
  });

  const { port } = await startServer(
    t,
    {
      generate: async ({ onChunk }) => {
        onChunk('First ');
        // Hold until client proves it already received the first live chunk AND keepalive fired
        await firstChunkReceivedByClient;
        await new Promise((r) => setTimeout(r, 70));
        onChunk('Second');
        return {
          text: 'First Second',
          finishReason: 'stop',
          reasoning: 'hidden thought',
          usage: { inputTokens: 15, outputTokens: 6, totalTokens: 21, cachedReadTokens: 3 },
        };
      },
    },
    { keepaliveMs: 25 },
  );

  // Stream with include_usage: true
  const rawSse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: authHeaders(),
    }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/event-stream/i);
      assert.equal(res.headers['x-agy-session-mode'], 'stateless');
      assertNoCorsHeaders(res.headers);

      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('First ')) {
          releaseSecondChunk();
        }
      });
      res.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.end(JSON.stringify({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'stream me' }],
      stream: true,
      stream_options: { include_usage: true },
    }));
  });

  const { comments, dataLines } = parseSseFrames(rawSse);
  assert.ok(comments.length >= 1, 'Expected at least one SSE keepalive comment after stream start');
  assert.equal(dataLines.at(-1), '[DONE]');

  const frames = dataLines.slice(0, -1).map((line) => JSON.parse(line));
  assert.equal(frames[0].object, 'chat.completion.chunk');
  assert.deepEqual(frames[0].choices[0].delta, { role: 'assistant' });
  assert.equal(frames[0].choices[0].finish_reason, null);

  const contentFrames = frames.filter((f) => f.choices?.[0]?.delta?.content !== undefined);
  assert.deepEqual(contentFrames.map((f) => f.choices[0].delta.content), ['First ', 'Second']);

  const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason === 'stop');
  assert.ok(finishFrame, 'Expected finish_reason chunk');
  assert.deepEqual(finishFrame.choices[0].delta, {});

  const usageFrame = frames.at(-1);
  assert.deepEqual(usageFrame.choices, []);
  assert.deepEqual(usageFrame.usage, {
    prompt_tokens: 15,
    completion_tokens: 6,
    total_tokens: 21,
    prompt_tokens_details: { cached_tokens: 3 },
  });
  assert.doesNotMatch(rawSse, /hidden thought|reasoning/);
});

test('streaming SSE without include_usage omits usage frame; handles empty or non-chunked resolve without fabricating', async (t) => {
  const { baseUrl } = await startServer(t, {
    generate: async ({ messages }) => {
      if (messages[0].content === 'empty') {
        return { text: '', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } };
      }
      return { text: 'Whole reply', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } };
    },
  });

  const res1 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'whole' }], stream: true }),
  });
  assert.equal(res1.status, 200);
  const { dataLines: lines1 } = parseSseFrames(await res1.text());
  assert.equal(lines1.at(-1), '[DONE]');
  const frames1 = lines1.slice(0, -1).map((l) => JSON.parse(l));
  assert.equal(frames1.some((f) => f.usage !== undefined), false);
  const joined1 = frames1.map((f) => f.choices?.[0]?.delta?.content || '').join('');
  assert.equal(joined1, 'Whole reply');

  const res2 = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'empty' }], stream: true }),
  });
  assert.equal(res2.status, 200);
  const { dataLines: lines2 } = parseSseFrames(await res2.text());
  assert.equal(lines2.at(-1), '[DONE]');
  const frames2 = lines2.slice(0, -1).map((l) => JSON.parse(l));
  const joined2 = frames2.map((f) => f.choices?.[0]?.delta?.content || '').join('');
  assert.equal(joined2, '');
});

test('error before first body data preserves HTTP status and Retry-After even when stream=true; never leaks internal error', async (t) => {
  const { baseUrl } = await startServer(t, {
    generate: async () => {
      const err = new Error('INTERNAL_SECRET_Bearer_sk-99999_stack_details');
      err.statusCode = 429;
      err.publicMessage = 'Rate limit reached, retry later';
      err.retryAfter = 37;
      throw err;
    },
  });

  for (const stream of [false, true]) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream }),
    });
    assert.equal(res.status, 429, `Expected HTTP 429 for stream=${stream}`);
    assert.equal(res.headers.get('retry-after'), '37');
    assert.equal(res.headers.get('x-agy-session-mode'), 'stateless');
    assert.match(res.headers.get('content-type'), /application\/json/i);
    const bodyText = await res.text();
    assert.doesNotMatch(bodyText, /INTERNAL_SECRET|sk-99999|stack_details/);
    const json = JSON.parse(bodyText);
    assert.equal(json.error.message, 'Rate limit reached, retry later');
    assert.equal(json.error.type, 'rate_limit_error');
  }
});

test('error after SSE headers emits safe SSE error frame and never echoes raw err.message', async (t) => {
  const { baseUrl } = await startServer(t, {
    generate: async ({ onChunk }) => {
      onChunk('Partial ');
      const err = new Error('SENSITIVE_DB_CREDENTIAL_xyz');
      err.statusCode = 502;
      err.publicMessage = 'Upstream stream interrupted';
      throw err;
    },
  });

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/i);
  const text = await res.text();
  assert.doesNotMatch(text, /SENSITIVE_DB_CREDENTIAL_xyz/);
  const { dataLines } = parseSseFrames(text);
  assert.equal(dataLines.at(-1), '[DONE]');
  const parsed = dataLines.slice(0, -1).map((l) => JSON.parse(l));
  assert.ok(parsed.some((f) => f.choices?.[0]?.delta?.content === 'Partial '));
  const errFrame = parsed.find((f) => f.error);
  assert.ok(errFrame, 'Expected SSE error frame');
  assert.equal(errFrame.error.message, 'Upstream stream interrupted');
});

test('unstructured callback errors never leak err.message or credentials', async (t) => {
  const secret = 'TOP_SECRET_TOKEN_abcdef12345';
  const { baseUrl } = await startServer(t, {
    models: async () => { throw new Error(secret); },
    usage: async () => { throw new Error(secret); },
    quota: async () => { throw new Error(secret); },
    generate: async () => { throw new Error(secret); },
  });

  const endpoints = [
    ['GET', '/v1/models', undefined],
    ['GET', '/v1/usage', undefined],
    ['GET', '/v1/quota', undefined],
    ['POST', '/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })],
  ];

  for (const [method, endpoint, body] of endpoints) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: authHeaders(),
      body,
    });
    assert.equal(res.status, 500, `Expected 500 for ${method} ${endpoint}`);
    const text = await res.text();
    assert.doesNotMatch(text, new RegExp(secret));
    const json = JSON.parse(text);
    assert.equal(json.error.message, 'Internal server error');
  }
});

test('maxBodyBytes bounds both Content-Length and chunked request bodies with 413', async (t) => {
  const { port, calls } = await startServer(t, {}, { maxBodyBytes: 128 });
  const bigBody = JSON.stringify({
    model: 'm',
    messages: [{ role: 'user', content: 'a'.repeat(512) }],
  });

  // 1. With Content-Length
  const res1 = await rawRequest({
    port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      ...authHeaders(),
      'Content-Length': String(Buffer.byteLength(bigBody)),
    },
    body: bigBody,
  });
  assert.equal(res1.statusCode, 413);

  // 2. With chunked Transfer-Encoding (no Content-Length)
  const res2 = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => {
      // ignore ECONNRESET after 413 response
    });
    req.write(bigBody.slice(0, 100));
    req.write(bigBody.slice(100));
    req.end();
    setTimeout(() => reject(new Error('Timed out waiting for 413')), 2000).unref();
  });
  assert.equal(res2.statusCode, 413);
  assert.equal(calls.generate.length, 0);
});

test('client disconnect aborts generate signal (streaming & non-streaming) and mid-body disconnect is safe', async (t) => {
  let streamAbortedResolve;
  const streamAborted = new Promise((resolve) => { streamAbortedResolve = resolve; });
  let nonStreamAbortedResolve;
  const nonStreamAborted = new Promise((resolve) => { nonStreamAbortedResolve = resolve; });

  const { port, baseUrl } = await startServer(t, {
    generate: async ({ messages, signal, onChunk }) => {
      const prompt = messages[0].content;
      if (prompt === 'hold-stream') {
        onChunk('Start...');
        return await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            streamAbortedResolve(true);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      if (prompt === 'hold-json') {
        return await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            nonStreamAbortedResolve(true);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      return { text: 'alive', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
  });

  // 1. Streaming disconnect
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: authHeaders(),
    }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hold-stream' }], stream: true }));
    setTimeout(() => reject(new Error('Timed out waiting for first stream chunk')), 2000).unref();
  });
  assert.equal(await streamAborted, true);

  // 2. Non-streaming disconnect
  const req2 = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: authHeaders(),
  });
  req2.on('error', () => {});
  req2.end(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hold-json' }] }));
  setTimeout(() => req2.destroy(), 30);
  assert.equal(await nonStreamAborted, true);

  // 3. Mid-body abrupt disconnect
  const req3 = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      ...authHeaders(),
      'Content-Length': '100',
    },
  });
  req3.on('error', () => {});
  req3.write('{"model":"m"');
  setTimeout(() => req3.destroy(), 20);
  await new Promise((r) => setTimeout(r, 60));

  // Server must still be healthy and serve subsequent requests
  const ok = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).choices[0].message.content, 'alive');
});

test('delayed pre-stream error (longer than keepaliveMs) still preserves HTTP 429 and Retry-After header', async (t) => {
  const { baseUrl } = await startServer(
    t,
    {
      generate: async ({ onChunk }) => {
        onChunk(''); // empty chunk must not open SSE headers
        await new Promise((r) => setTimeout(r, 60));
        const err = new Error('PRIVATE_QUEUE_TRACE_token_xyz');
        err.statusCode = 429;
        err.headers = { 'Retry-After': '15' };
        throw err;
      },
    },
    { keepaliveMs: 20 },
  );

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '15');
  assert.match(res.headers.get('content-type'), /application\/json/i);
  const text = await res.text();
  assert.doesNotMatch(text, /PRIVATE_QUEUE_TRACE|token_xyz/);
  assert.equal(JSON.parse(text).error.message, 'Too many requests');
});

test('malformed raw HTTP request is handled safely without crashing the server', async (t) => {
  const { port, baseUrl } = await startServer(t);

  const rawResponse = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write('NOT A VALID HTTP REQUEST\r\n\r\n');
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
  assert.match(rawResponse, /^HTTP\/1\.1 400 Bad Request/);

  // Server remains healthy
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
});

test('reject unsupported structured output and malformed speaker names before generation', async t => {
  const {port,calls} = await startServer(t);
  const message = {role:'user',content:'Hello'};
  const post = overrides => rawRequest({port,method:'POST',path:'/v1/chat/completions',headers:authHeaders(),
    body:JSON.stringify({model:'m',messages:[message], ...overrides})});
  const invalid = [{response_format:{type:'json_schema'}},{response_format:{type:'json_object'}},
    ...[{}, 'bad\nname', 'end]'].map(name => ({messages:[{...message,name}]}))];
  const responses = await Promise.all(invalid.map(post));
  assert.deepEqual(responses.map(r => r.statusCode), invalid.map(() => 400));
  assert.equal(calls.generate.length,0);
  assert.equal((await post({response_format:{type:'text'},messages:[{...message,name:'小王'}]})).statusCode,200);
});
