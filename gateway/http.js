import crypto from 'node:crypto';
import http from 'node:http';

const DEFAULT_MAX_BODY_BYTES = 2097152;
const DEFAULT_KEEPALIVE_MS = 15000;

const SESSION_MODES = new Set(['story', 'stateless', 'background']);
const ALLOWED_ROLES = new Set(['system', 'developer', 'user', 'assistant']);
const SESSION_ID_RE = /^[A-Za-z0-9.:_-]{1,128}$/;
const BEARER_HEADER_RE = /^Bearer ([^\s\x00-\x1f\x7f]+)$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const FORBIDDEN_TOP_LEVEL_KEYS = [
  'tools',
  'tool_choice',
  'functions',
  'function_call',
  'parallel_tool_calls',
  'web_search_options',
  'audio',
  'images',
];

const FORBIDDEN_MESSAGE_KEYS = [
  'tool_calls',
  'function_call',
  'tool_call_id',
  'audio',
  'images',
  'attachments',
];

const FORBIDDEN_PART_KEYS = [
  'image_url',
  'image',
  'input_image',
  'audio',
  'input_audio',
  'file',
  'file_url',
  'video_url',
  'tool_use',
  'tool_result',
];

const ROUTES = new Map([
  ['/v1/models', { kind: 'models', method: 'GET', routeMode: undefined }],
  ['/story/v1/models', { kind: 'models', method: 'GET', routeMode: 'story' }],
  ['/stateless/v1/models', { kind: 'models', method: 'GET', routeMode: 'stateless' }],
  ['/background/v1/models', { kind: 'models', method: 'GET', routeMode: 'background' }],
  ['/v1/usage', { kind: 'usage', method: 'GET' }],
  ['/v1/quota', { kind: 'quota', method: 'GET' }],
  ['/v1/chat/completions', { kind: 'chat', method: 'POST', routeMode: undefined }],
  ['/story/v1/chat/completions', { kind: 'chat', method: 'POST', routeMode: 'story' }],
  ['/stateless/v1/chat/completions', { kind: 'chat', method: 'POST', routeMode: 'stateless' }],
  ['/background/v1/chat/completions', { kind: 'chat', method: 'POST', routeMode: 'background' }],
]);

const DEFAULT_ERROR_MESSAGES = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  409: 'Conflict',
  413: 'Request body too large',
  429: 'Too many requests',
  500: 'Internal server error',
  502: 'Bad gateway',
  503: 'Service unavailable',
  504: 'Gateway timeout',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorTypeForStatus(statusCode) {
  if (statusCode === 401) return 'authentication_error';
  if (statusCode === 403) return 'permission_error';
  if (statusCode === 404) return 'not_found_error';
  if (statusCode === 409) return 'conflict_error';
  if (statusCode === 429) return 'rate_limit_error';
  if (statusCode >= 400 && statusCode < 500) return 'invalid_request_error';
  return 'server_error';
}

function extractRetryAfter(err) {
  if (!err || typeof err !== 'object') return null;
  let raw = err.retryAfter;
  if (raw === undefined && err.retryAfterSeconds !== undefined) {
    raw = err.retryAfterSeconds;
  }
  if (raw === undefined && isPlainObject(err.headers)) {
    for (const [key, value] of Object.entries(err.headers)) {
      if (key.toLowerCase() === 'retry-after') {
        raw = value;
        break;
      }
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return String(Math.ceil(raw));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 128 && !/[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function toSafeCallbackError(err) {
  const statusCode =
    err && typeof err === 'object' && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode <= 599
      ? err.statusCode
      : 500;
  const publicMessage =
    err && typeof err === 'object' && typeof err.publicMessage === 'string' && err.publicMessage.trim().length > 0
      ? err.publicMessage
      : DEFAULT_ERROR_MESSAGES[statusCode] || (statusCode >= 500 ? 'Internal server error' : 'Bad request');

  return {
    statusCode,
    message: publicMessage,
    type: errorTypeForStatus(statusCode),
    retryAfter: extractRetryAfter(err),
  };
}

function sendJson(req, res, statusCode, payload, extraHeaders = {}, closeUnread = false) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  const shouldClose = closeUnread && !req.complete;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (shouldClose) {
    headers.Connection = 'close';
    req.pause();
  }
  res.writeHead(statusCode, headers);
  res.end(body, () => {
    if (shouldClose && !req.destroyed) {
      req.destroy();
    }
  });
}

function sendError(req, res, statusCode, message, { extraHeaders = {}, closeUnread = false } = {}) {
  sendJson(
    req,
    res,
    statusCode,
    {
      error: {
        message,
        type: errorTypeForStatus(statusCode),
        param: null,
        code: null,
      },
    },
    extraHeaders,
    closeUnread,
  );
}

function sendCallbackError(req, res, err, extraHeaders = {}) {
  const safe = toSafeCallbackError(err);
  const headers = { ...extraHeaders };
  if (safe.retryAfter !== null) {
    headers['Retry-After'] = safe.retryAfter;
  }
  if (safe.statusCode === 401 && !headers['WWW-Authenticate']) {
    headers['WWW-Authenticate'] = 'Bearer';
  }
  sendError(req, res, safe.statusCode, safe.message, {
    extraHeaders: headers,
    closeUnread: !req.complete,
  });
}

export { extractBearerToken, sendJson, readJsonBody };

function extractBearerToken(req) {
  const rawHeaders = req.rawHeaders || [];
  let found = null;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === 'authorization') {
      count += 1;
      found = rawHeaders[i + 1];
    }
  }
  if (count !== 1 || typeof found !== 'string') return null;
  const match = BEARER_HEADER_RE.exec(found);
  return match ? match[1] : null;
}

function readJsonBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        req.pause();
        reject({ statusCode: 413, publicMessage: 'Request body too large' });
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
      req.removeListener('error', onError);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        fail({ statusCode: 413, publicMessage: 'Request body too large' });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim().length === 0) {
        reject({ statusCode: 400, publicMessage: 'Invalid JSON request body' });
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject({ statusCode: 400, publicMessage: 'Invalid JSON request body' });
      }
    };

    const onAborted = () => fail({ disconnected: true });
    const onClose = () => {
      if (!req.complete) fail({ disconnected: true });
    };
    const onError = () => fail({ disconnected: true });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    req.on('error', onError);
  });
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 'messages must be a non-empty array';
  }
  for (const msg of messages) {
    if (!isPlainObject(msg)) {
      return 'Each message must be an object';
    }
    if (typeof msg.role !== 'string' || !ALLOWED_ROLES.has(msg.role)) {
      return 'Message role must be system, developer, user, or assistant';
    }
    if (msg.name !== undefined && (typeof msg.name !== 'string' || msg.name.length > 128 ||
        CONTROL_CHARS_RE.test(msg.name) || /[\[\]]/.test(msg.name))) {
      return 'Invalid message name';
    }
    for (const key of FORBIDDEN_MESSAGE_KEYS) {
      if (msg[key] !== undefined) {
        return 'Unsupported message field';
      }
    }
    if (typeof msg.content === 'string') {
      continue;
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      for (const part of msg.content) {
        if (!isPlainObject(part) || part.type !== 'text' || typeof part.text !== 'string') {
          return 'Message content parts must be text only';
        }
        for (const key of FORBIDDEN_PART_KEYS) {
          if (part[key] !== undefined) {
            return 'Unsupported content part field';
          }
        }
      }
      continue;
    }
    return 'Message content must be a string or non-empty array of text parts';
  }
  return null;
}

function validateChatRequest(body, routeMode) {
  if (!isPlainObject(body)) {
    return { error: 'Request body must be a JSON object' };
  }

  // Session mode resolution and conflict check
  const requestedMode = body.agy_session_mode;
  if (requestedMode !== undefined) {
    if (typeof requestedMode !== 'string' || !SESSION_MODES.has(requestedMode)) {
      return { error: 'Invalid agy_session_mode' };
    }
    if (routeMode && requestedMode !== routeMode) {
      return { error: 'agy_session_mode conflicts with route' };
    }
  }
  const sessionMode = routeMode ?? requestedMode ?? 'stateless';

  // Story mode requires explicit agy_session_id
  let sessionId;
  if (sessionMode === 'story') {
    if (typeof body.agy_session_id !== 'string' || !SESSION_ID_RE.test(body.agy_session_id)) {
      return { error: 'story mode requires valid agy_session_id' };
    }
    sessionId = body.agy_session_id;
  }

  // Model validation
  if (
    typeof body.model !== 'string' ||
    body.model.length > 128 ||
    body.model.trim().length === 0 ||
    CONTROL_CHARS_RE.test(body.model)
  ) {
    return { error: 'model must be a non-empty string up to 128 characters' };
  }
  const model = body.model.trim();

  // Reject unsupported capabilities instead of silently discarding
  for (const key of FORBIDDEN_TOP_LEVEL_KEYS) {
    if (body[key] !== undefined) {
      return { error: 'Unsupported parameter for text-only gateway' };
    }
  }

  if (body.response_format != null && body.response_format.type !== 'text') {
    return { error: 'Only text response_format is supported' };
  }
  if (body.n !== undefined && body.n !== 1) {
    return { error: 'Only n=1 is supported' };
  }
  if (body.best_of !== undefined && body.best_of !== 1) {
    return { error: 'Only single-output generation is supported' };
  }
  if (body.modalities !== undefined) {
    if (!Array.isArray(body.modalities) || body.modalities.length !== 1 || body.modalities[0] !== 'text') {
      return { error: 'Only text modality is supported' };
    }
  }

  // Stream & stream_options validation
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return { error: 'stream must be a boolean' };
  }
  const stream = body.stream === true;

  let includeUsage = false;
  if (body.stream_options !== undefined && body.stream_options !== null) {
    if (!isPlainObject(body.stream_options)) {
      return { error: 'stream_options must be an object' };
    }
    if (
      body.stream_options.include_usage !== undefined &&
      typeof body.stream_options.include_usage !== 'boolean'
    ) {
      return { error: 'stream_options.include_usage must be a boolean' };
    }
    includeUsage = stream && body.stream_options.include_usage === true;
  }

  // Messages validation (messages kept unchanged)
  const messagesError = validateMessages(body.messages);
  if (messagesError) {
    return { error: messagesError };
  }

  return {
    model,
    messages: body.messages,
    sessionMode,
    sessionId,
    stream,
    includeUsage,
  };
}

function formatUsage(usage) {
  const promptTokens =
    typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const completionTokens =
    typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  const totalTokens =
    typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? usage.totalTokens
      : promptTokens + completionTokens;

  const formatted = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };

  if (typeof usage?.cachedReadTokens === 'number' && Number.isFinite(usage.cachedReadTokens)) {
    formatted.prompt_tokens_details = { cached_tokens: usage.cachedReadTokens };
  }

  return formatted;
}

function formatFinishReason(finishReason) {
  return typeof finishReason === 'string' && finishReason.length > 0 ? finishReason : 'stop';
}

function safeWrite(res, data) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(data);
    return true;
  } catch {
    return false;
  }
}

function writeSseData(res, payload) {
  return safeWrite(res, `data: ${JSON.stringify(payload)}\n\n`);
}

function endSse(res) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write('data: [DONE]\n\n');
    res.end();
  } catch {
    // ignore broken socket
  }
}

export function createGatewayServer({
  authenticate,
  admin,
  models,
  generate,
  usage,
  quota,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
} = {}) {
  const bodyLimit =
    Number.isInteger(maxBodyBytes) && maxBodyBytes > 0 ? maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
  const sseKeepaliveMs =
    typeof keepaliveMs === 'number' && Number.isFinite(keepaliveMs) && keepaliveMs > 0
      ? keepaliveMs
      : DEFAULT_KEEPALIVE_MS;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendCallbackError(req, res, err);
      } else if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  async function handleRequest(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      sendError(req, res, 400, 'Malformed request URL', { closeUnread: true });
      return;
    }

    if (admin && (pathname === '/admin' || pathname.startsWith('/admin/'))) {
      return admin(req, res, pathname);
    }

    // Minimal public health endpoint
    if (req.method === 'GET' && pathname === '/health') {
      sendJson(req, res, 200, { ok: true });
      return;
    }

    // Strict Authorization Bearer auth BEFORE reading any request body
    const rawToken = extractBearerToken(req);
    if (!rawToken) {
      sendError(req, res, 401, 'Unauthorized', {
        extraHeaders: { 'WWW-Authenticate': 'Bearer' },
        closeUnread: true,
      });
      return;
    }

    if (typeof authenticate !== 'function') {
      sendError(req, res, 500, 'Internal server error', { closeUnread: true });
      return;
    }

    let appId;
    try {
      appId = await authenticate(rawToken);
    } catch (err) {
      sendCallbackError(req, res, err);
      return;
    }

    if (typeof appId !== 'string' || appId.length === 0 || appId.trim().length === 0) {
      sendError(req, res, 401, 'Unauthorized', {
        extraHeaders: { 'WWW-Authenticate': 'Bearer' },
        closeUnread: true,
      });
      return;
    }

    if (pathname === '/health') {
      sendError(req, res, 405, 'Method not allowed', {
        extraHeaders: { Allow: 'GET' },
        closeUnread: true,
      });
      return;
    }

    const route = ROUTES.get(pathname);
    if (!route) {
      sendError(req, res, 404, 'Not found', { closeUnread: true });
      return;
    }

    if (req.method !== route.method) {
      sendError(req, res, 405, 'Method not allowed', {
        extraHeaders: { Allow: route.method },
        closeUnread: true,
      });
      return;
    }

    if (route.kind === 'models') {
      if (typeof models !== 'function') {
        sendError(req, res, 500, 'Internal server error');
        return;
      }
      try {
        const ids = await models();
        if (!Array.isArray(ids)) {
          throw new Error('models() must return an array');
        }
        const data = ids
          .filter((id) => typeof id === 'string' && id.length > 0)
          .map((id) => ({
            id,
            object: 'model',
            created: 0,
            owned_by: 'agy',
          }));
        sendJson(req, res, 200, { object: 'list', data }, {
          'X-AGY-Session-Mode': route.routeMode ?? 'stateless',
        });
      } catch (err) {
        sendCallbackError(req, res, err);
      }
      return;
    }

    if (route.kind === 'usage') {
      if (typeof usage !== 'function') {
        sendError(req, res, 500, 'Internal server error');
        return;
      }
      try {
        const result = await usage(appId);
        sendJson(req, res, 200, result ?? {});
      } catch (err) {
        sendCallbackError(req, res, err);
      }
      return;
    }

    if (route.kind === 'quota') {
      if (typeof quota !== 'function') {
        sendError(req, res, 500, 'Internal server error');
        return;
      }
      try {
        const result = await quota();
        sendJson(req, res, 200, result ?? {});
      } catch (err) {
        sendCallbackError(req, res, err);
      }
      return;
    }

    if (route.kind === 'chat') {
      await handleChat(req, res, appId, route.routeMode);
    }
  }

  async function handleChat(req, res, appId, routeMode) {
    let body;
    try {
      body = await readJsonBody(req, bodyLimit);
    } catch (err) {
      if (err && err.disconnected) return;
      sendCallbackError(req, res, err);
      return;
    }

    const validated = validateChatRequest(body, routeMode);
    if (validated.error) {
      sendError(req, res, 400, validated.error);
      return;
    }

    if (typeof generate !== 'function') {
      sendError(req, res, 500, 'Internal server error');
      return;
    }

    const { model, messages, sessionMode, sessionId, stream, includeUsage } = validated;
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const modeHeader = { 'X-AGY-Session-Mode': sessionMode };

    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once('close', onDisconnect);
    res.once('error', onDisconnect);

    if (req.aborted || res.destroyed) {
      abortController.abort();
      res.removeListener('close', onDisconnect);
      res.removeListener('error', onDisconnect);
      return;
    }

    if (!stream) {
      try {
        const generateArgs = {
          appId,
          model,
          messages,
          sessionMode,
          ...(sessionMode === 'story' ? { sessionId } : {}),
          signal: abortController.signal,
          onChunk: () => {},
        };
        const result = await generate(generateArgs);
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;

        sendJson(
          req,
          res,
          200,
          {
            id: completionId,
            object: 'chat.completion',
            created,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: typeof result?.text === 'string' ? result.text : '',
                },
                finish_reason: formatFinishReason(result?.finishReason),
              },
            ],
            usage: formatUsage(result?.usage),
          },
          modeHeader,
        );
      } catch (err) {
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
        sendCallbackError(req, res, err, modeHeader);
      } finally {
        res.removeListener('close', onDisconnect);
        res.removeListener('error', onDisconnect);
      }
      return;
    }

    // Streaming SSE response: defer headers until first body data so pre-stream errors preserve HTTP status
    let sseStarted = false;
    let emittedText = false;
    let finished = false;
    let keepaliveTimer = null;

    const stopKeepalive = () => {
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };
    abortController.signal.addEventListener('abort', stopKeepalive, { once: true });

    const startSse = (withKeepalive) => {
      if (sseStarted || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      sseStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-AGY-Session-Mode': sessionMode,
      });
      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant' },
            finish_reason: null,
          },
        ],
      });
      if (withKeepalive) {
        keepaliveTimer = setInterval(() => {
          if (finished || abortController.signal.aborted || res.writableEnded || res.destroyed) {
            stopKeepalive();
            return;
          }
          safeWrite(res, ': keepalive\n\n');
        }, sseKeepaliveMs);
        keepaliveTimer.unref?.();
      }
    };

    const onChunk = (text) => {
      if (finished || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      if (typeof text !== 'string' || text.length === 0) return;
      startSse(true);
      emittedText = true;
      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { content: text },
            finish_reason: null,
          },
        ],
      });
    };

    try {
      const generateArgs = {
        appId,
        model,
        messages,
        sessionMode,
        ...(sessionMode === 'story' ? { sessionId } : {}),
        signal: abortController.signal,
        onChunk,
      };
      const result = await generate(generateArgs);
      finished = true;
      stopKeepalive();

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;

      if (!sseStarted) {
        startSse(false);
      }

      if (!emittedText && typeof result?.text === 'string' && result.text.length > 0) {
        writeSseData(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: result.text },
              finish_reason: null,
            },
          ],
        });
      }

      writeSseData(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: formatFinishReason(result?.finishReason),
          },
        ],
      });

      if (includeUsage) {
        writeSseData(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: formatUsage(result?.usage),
        });
      }

      endSse(res);
    } catch (err) {
      finished = true;
      stopKeepalive();

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;

      if (!res.headersSent) {
        sendCallbackError(req, res, err, modeHeader);
      } else {
        const safe = toSafeCallbackError(err);
        writeSseData(res, {
          error: {
            message: safe.message,
            type: safe.type,
            param: null,
            code: null,
          },
        });
        endSse(res);
      }
    } finally {
      finished = true;
      stopKeepalive();
      res.removeListener('close', onDisconnect);
      res.removeListener('error', onDisconnect);
    }
  }

  return server;
}
