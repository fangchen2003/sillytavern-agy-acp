import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB_DIR = path.join(ROOT, 'gateway', 'web');
const HTML_PATH = path.join(WEB_DIR, 'index.html');
const CSS_PATH = path.join(WEB_DIR, 'admin.css');
const JS_PATH = path.join(WEB_DIR, 'admin.js');

function readAsset(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function createMiniDom(html) {
  class MiniClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _syncFromAttr(val) {
      this.set = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      const val = [...this.set].join(' ');
      if (val) this.el._attrs.set('class', val);
      else this.el._attrs.delete('class');
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this._syncToAttr();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this._syncToAttr();
    }
    toggle(name, force) {
      const has = this.set.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this._syncToAttr();
      return next;
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  class MiniElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this._attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this._textContent = '';
      this._listeners = new Map();
      this.classList = new MiniClassList(this);
      this.dataset = new Proxy(
        {},
        {
          get: (_t, key) => {
            const attr = 'data-' + String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            return this._attrs.get(attr);
          },
          set: (_t, key, value) => {
            const attr = 'data-' + String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            this._attrs.set(attr, String(value));
            return true;
          },
        },
      );
      this.value = '';
      this.disabled = false;
      this.open = false;
      this.hidden = false;
      this.max = 100;
      this.min = '';
      this.type = '';
      this.name = '';
      this.focused = false;
      Object.defineProperty(this, 'innerHTML', {
        get() {
          throw new Error('innerHTML access is forbidden');
        },
        set() {
          throw new Error('innerHTML mutation is forbidden');
        },
      });
      Object.defineProperty(this, 'style', {
        get() {
          throw new Error('inline style mutation is forbidden');
        },
      });
    }

    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this._attrs.set('id', String(v));
      this.ownerDocument._byId.set(String(v), this);
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      this._attrs.set('class', String(v));
      this.classList._syncFromAttr(v);
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = v == null ? '' : String(v);
    }

    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      if (k === 'style') throw new Error('setAttribute("style") is forbidden');
      const v = String(value);
      this._attrs.set(k, v);
      if (k === 'id') this.ownerDocument._byId.set(v, this);
      if (k === 'class') this.classList._syncFromAttr(v);
      if (k === 'hidden') this.hidden = true;
      if (k === 'value') this.value = v;
      if (k === 'type') this.type = v;
      if (k === 'name') this.name = v;
      if (k === 'min') this.min = v;
      if (k === 'max') this.max = Number.isFinite(Number(v)) ? Number(v) : v;
      if (k === 'disabled') this.disabled = true;
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(name) {
      const k = String(name).toLowerCase();
      this._attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
      if (k === 'disabled') this.disabled = false;
    }
    hasAttribute(name) {
      return this._attrs.has(String(name).toLowerCase());
    }

    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        for (const c of [...child.children]) this.appendChild(c);
        child.children = [];
        return child;
      }
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const span = new MiniElement('#TEXT', this.ownerDocument);
          span._textContent = n;
          this.appendChild(span);
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      const ev = {
        type: event.type,
        target: event.target || this,
        currentTarget: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        ...event,
      };
      for (const fn of [...(this._listeners.get(ev.type) || [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    }

    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', target: this });
    }
    focus() {
      this.ownerDocument.activeElement = this;
      this.focused = true;
    }
    select() {}
    showModal() {
      this.open = true;
    }
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent({ type: 'close', target: this });
    }
    reset() {
      for (const el of this.querySelectorAll('input,select')) {
        if (el.tagName === 'INPUT') el.value = el.getAttribute('value') || '';
      }
    }

    _matches(selector) {
      const s = selector.trim();
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(s);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        if (!this._attrs.has(attr.toLowerCase())) return false;
        return val === undefined ? true : this._attrs.get(attr.toLowerCase()) === val;
      }
      return this.tagName === s.toUpperCase();
    }

    querySelectorAll(selector) {
      const parts = selector.split(',').map((p) => p.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some((p) => child._matches(p))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur._matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
  }

  const doc = {
    _byId: new Map(),
    _listeners: new Map(),
    visibilityState: 'visible',
    activeElement: null,
    body: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MiniElement(tag, doc);
    },
    createDocumentFragment() {
      return new MiniElement('#FRAGMENT', doc);
    },
    getElementById(id) {
      return doc._byId.get(id) || null;
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!doc._listeners.has(type)) doc._listeners.set(type, []);
      doc._listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(doc._listeners.get(event.type) || [])]) {
        fn(event);
      }
    },
  };
  doc.body = new MiniElement('body', doc);

  // Lightweight HTML element parser sufficient for static template elements in index.html.
  const voidTags = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);
  const stack = [doc.body];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
  let match;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[1]) {
      const closing = match[1].toUpperCase();
      while (stack.length > 1 && stack[stack.length - 1].tagName !== closing) {
        stack.pop();
      }
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (!match[2]) continue;
    const tag = match[2].toLowerCase();
    if (tag === 'html' || tag === 'head' || tag === 'body' || tag === '!doctype') continue;
    const el = new MiniElement(tag, doc);
    const attrStr = match[3] || '';
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      el.setAttribute(am[1], am[2] ?? '');
    }
    stack[stack.length - 1].appendChild(el);
    if (!match[4] && !voidTags.has(tag)) {
      stack.push(el);
    }
  }

  return doc;
}

test('UI assets exist and satisfy strict CSP, relative /admin/ paths, and no-external-resource rules', () => {
  for (const p of [HTML_PATH, CSS_PATH, JS_PATH]) {
    assert.ok(fs.existsSync(p), `Missing required asset: ${path.relative(ROOT, p)}`);
  }

  const html = readAsset(HTML_PATH);
  const css = readAsset(CSS_PATH);
  const js = readAsset(JS_PATH);

  // Language and relative assets under /admin/
  assert.match(html, /<html[^>]+lang="zh-CN"/i);
  assert.match(html, /<link[^>]+rel="stylesheet"[^>]+href="(\.\/)?admin\.css"/i);
  assert.match(html, /<script[^>]+src="(\.\/)?admin\.js"[^>]*>\s*<\/script>/i);

  // No external resources anywhere
  for (const [name, content] of [
    ['index.html', html],
    ['admin.css', css],
    ['admin.js', js],
  ]) {
    assert.doesNotMatch(content, /https?:\/\//i, `${name} must not reference external http(s) URLs`);
    assert.doesNotMatch(content, /["'(]\/\//, `${name} must not reference protocol-relative URLs`);
    assert.doesNotMatch(content, /@import\b/i, `${name} must not use CSS @import`);
  }

  // Strict CSP: no inline styles, no inline scripts, no HTML event handlers, no style attributes
  assert.doesNotMatch(html, /<style\b/i, 'index.html must not contain <style>');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'index.html must not contain inline <script>');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'index.html must not contain style= attributes');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'index.html must not contain inline on* event handlers');
  assert.doesNotMatch(html, /javascript:/i, 'index.html must not contain javascript: URLs');

  // JS CSP & XSS & token storage hygiene
  assert.doesNotMatch(js, /\binnerHTML\b/, 'admin.js must never use innerHTML');
  assert.doesNotMatch(js, /\bouterHTML\b/, 'admin.js must never use outerHTML');
  assert.doesNotMatch(js, /\binsertAdjacentHTML\b/, 'admin.js must never use insertAdjacentHTML');
  assert.doesNotMatch(js, /\bdocument\.write\b/, 'admin.js must never use document.write');
  assert.doesNotMatch(js, /\.style\b/, 'admin.js must not mutate inline styles');
  assert.doesNotMatch(js, /setAttribute\(\s*['"]style['"]/, 'admin.js must not set style attribute');
  assert.doesNotMatch(js, /\b(localStorage|sessionStorage)\b/, 'admin.js must not use web storage');
  assert.doesNotMatch(js, /\bdocument\.cookie\b/, 'admin.js must not use cookies');
  assert.doesNotMatch(js, /\beval\s*\(|new\s+Function\b/, 'admin.js must not use dynamic code eval');
  assert.match(js, /\btextContent\b/, 'admin.js must render server data via textContent');
  assert.match(js, /createElement\(\s*['"]progress['"]\s*\)/, 'admin.js must use native <progress> elements');

  // Relative api/... endpoints only (never absolute /api/ or /admin/api/)
  assert.doesNotMatch(js, /['"`]\/(admin\/)?api\//, 'admin.js must use relative api/... paths');
  for (const endpoint of [
    'api/state',
    'api/models',
    'api/quota',
    'api/keys',
    'api/keys/disable',
    'api/keys/enable',
    'api/keys/revoke',
    'api/sessions/close',
    'api/settings',
  ]) {
    assert.ok(js.includes(endpoint), `admin.js must call relative endpoint ${endpoint}`);
  }

  // Dark charcoal #0f131a palette, mint accent, responsive media queries
  assert.match(css, /#0f131a/i, 'admin.css must use #0f131a charcoal background');
  assert.match(css, /@media\b/, 'admin.css must include responsive breakpoints');
  assert.match(css, /progress/i, 'admin.css must style native <progress> elements');

  // Valid JS syntax
  assert.doesNotThrow(() => new vm.Script(js, { filename: 'gateway/web/admin.js' }));
});

test('HTML structural contracts cover login, navigation, key creation, dialogs, filters, and all 5 settings', () => {
  const html = readAsset(HTML_PATH);

  // Single masked admin token input referencing node gateway/admin-token.js
  assert.match(html, /管理令牌/);
  assert.match(html, /node gateway\/admin-token\.js/);
  assert.match(html, /<input[^>]+type="password"[^>]*>/i);

  // All 5 runtime settings inputs with exact bounds
  assert.match(html, /name="maxQueue"[^>]*min="0"[^>]*max="64"|min="0"[^>]*max="64"[^>]*name="maxQueue"/);
  assert.match(html, /name="maxSessions"[^>]*min="1"[^>]*max="16"|min="1"[^>]*max="16"[^>]*name="maxSessions"/);
  assert.match(html, /name="idleMinutes"[^>]*min="1"[^>]*max="1440"|min="1"[^>]*max="1440"[^>]*name="idleMinutes"/);
  assert.match(html, /name="timeoutSeconds"[^>]*min="5"[^>]*max="1800"|min="5"[^>]*max="1800"[^>]*name="timeoutSeconds"/);
  assert.match(html, /name="waitSeconds"[^>]*min="1"[^>]*max="1800"|min="1"[^>]*max="1800"[^>]*name="waitSeconds"/);

  // Native dialogs for one-time secret and confirmation
  const dialogMatches = html.match(/<dialog\b/gi) || [];
  assert.ok(dialogMatches.length >= 2, 'index.html should provide native <dialog> elements for secret and confirmation');
});

test('admin.js behavioral contracts: auth, Bearer fetch, XSS-safe rendering, mutations, 401/logout races, and dirty settings preservation', async () => {
  const html = readAsset(HTML_PATH);
  const js = readAsset(JS_PATH);
  const doc = createMiniDom(html);

  const fetchCalls = [];
  const copiedTexts = [];
  let nextTimerId = 1;
  const timers = new Map();

  const sampleState = () => ({
    apps: [
      {
        appId: 'app-low',
        label: 'LowApp',
        createdAt: '2026-12-20T01:00:00.000Z',
        revokedAt: null,
        disabledAt: '2026-12-21T01:00:00.000Z',
        requests: 2,
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        cachedReadTokens: 20,
      },
      {
        appId: 'app-top',
        label: '<img src=x onerror=alert(1)>',
        createdAt: '2026-12-19T01:00:00.000Z',
        revokedAt: null,
        disabledAt: null,
        requests: 10,
        inputTokens: 4000,
        outputTokens: 1000,
        totalTokens: 5000,
        cachedReadTokens: 3000,
      },
      {
        appId: 'app-revoked',
        label: 'OldApp',
        createdAt: '2026-12-18T01:00:00.000Z',
        revokedAt: '2026-12-22T02:00:00.000Z',
        disabledAt: null,
        requests: 5,
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        cachedReadTokens: 500,
      },
    ],
    recent: [
      {
        appId: 'app-top',
        label: '<img src=x onerror=alert(1)>',
        createdAt: '2026-12-23T12:00:00.000Z',
        status: 'ok',
        model: 'gemini-3-pro',
        sessionMode: 'story',
        durationMs: 1250,
        totalTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
        cachedReadTokens: 300,
      },
      {
        appId: 'app-low',
        label: 'LowApp',
        createdAt: '2026-12-23T11:55:00.000Z',
        status: 'timeout',
        model: 'claude-sonnet',
        sessionMode: 'stateless',
        durationMs: 30000,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
      },
    ],
    runtime: {
      active: {
        appId: 'app-top',
        model: 'gemini-3-pro',
        sessionMode: 'story',
        startedAt: '2026-12-23T12:59:55.000Z',
      },
      queue: [{ appId: 'app-low', sessionMode: 'background', queuedAt: '2026-12-23T12:59:58.000Z' }],
      sessions: [
        {
          id: 'sess-1',
          appId: 'app-top',
          model: 'gemini-3-pro',
          lastUsedAt: '2026-12-23T12:50:00.000Z',
          turns: 4,
        },
      ],
      settings: {
        maxQueue: 8,
        maxSessions: 4,
        idleMinutes: 30,
        timeoutSeconds: 300,
        waitSeconds: 120,
      },
    },
  });

  let nextStateResponder = null;
  let force401 = false;
  let stateData = sampleState();

  function jsonResponse(status, body) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return body;
      },
      async text() {
        return JSON.stringify(body);
      },
    };
  }

  async function mockFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    if (force401) {
      return jsonResponse(401, { error: '管理令牌无效' });
    }
    if (url === 'api/state') {
      if (nextStateResponder) {
        const fn = nextStateResponder;
        nextStateResponder = null;
        return fn(options);
      }
      return jsonResponse(200, structuredClone(stateData));
    }
    if (url === 'api/models') {
      return jsonResponse(200, { models: ['gemini-3-pro', 'claude-sonnet'] });
    }
    if (url === 'api/quota') {
      return jsonResponse(200, {
        fetchedAt: '2026-12-23T12:59:00.000Z',
        groups: [
          {
            name: 'Gemini',
            buckets: [
              {
                name: '5小时窗口',
                window: '5h',
                remainingPercent: 72,
                resetTime: '2026-12-23T16:00:00.000Z',
              },
            ],
          },
        ],
      });
    }
    if (url === 'api/keys') {
      return jsonResponse(200, { appId: 'app-new', token: 'agy-secret-one-time-token-123456' });
    }
    if (
      url === 'api/keys/disable' ||
      url === 'api/keys/enable' ||
      url === 'api/keys/revoke' ||
      url === 'api/sessions/close' ||
      url === 'api/settings'
    ) {
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(404, { error: '未找到接口' });
  }

  const sandbox = {
    window: null,
    document: doc,
    fetch: mockFetch,
    AbortController,
    URL,
    Date,
    Intl,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Promise,
    Error,
    RegExp,
    console,
    navigator: {
      clipboard: {
        async writeText(text) {
          copiedTexts.push(text);
        },
      },
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms, interval: true });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(js, sandbox, { filename: 'gateway/web/admin.js' });

  const flush = async () => {
    for (let i = 0; i < 16; i++) await Promise.resolve();
  };

  // 1. Login flow: Bearer header, input cleared after login, loads state + models + quota
  const loginForm = doc.getElementById('login-form');
  const tokenInput = doc.getElementById('login-token');
  assert.ok(loginForm && tokenInput, 'login form and masked token input must exist');

  tokenInput.value = 'adm-secret-token-xyz';
  loginForm.dispatchEvent({ type: 'submit', target: loginForm });
  await flush();

  assert.equal(tokenInput.value, '', 'token input must be cleared immediately after login');
  const initialUrls = fetchCalls.map((c) => c.url);
  assert.ok(initialUrls.includes('api/state'));
  assert.ok(initialUrls.includes('api/models'));
  assert.ok(initialUrls.includes('api/quota'));
  for (const call of fetchCalls) {
    assert.equal(call.options.headers.Authorization, 'Bearer adm-secret-token-xyz');
  }

  // 2. XSS-safe textContent rendering + ranking by totalTokens + native <progress>
  const appsContainer = doc.getElementById('apps-list');
  assert.ok(appsContainer, 'apps-list container must exist');
  assert.ok(appsContainer.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.ok(appsContainer.textContent.includes('永久撤销'));
  assert.ok(appsContainer.textContent.includes('OldApp'), 'revoked app history must remain visible');
  assert.ok(appsContainer.textContent.indexOf('<img src=x onerror=alert(1)>') < appsContainer.textContent.indexOf('OldApp'));
  assert.ok(appsContainer.textContent.indexOf('OldApp') < appsContainer.textContent.indexOf('LowApp'));

  const quotaBox = doc.getElementById('quota-content');
  assert.ok(quotaBox, 'quota-content container must exist');
  const progressEls = quotaBox.querySelectorAll('progress');
  assert.ok(progressEls.length >= 1, 'quota must render native <progress> bars');

  // 3. Preserve dirty settings edits across background 5s poll
  const maxQueueInput = doc.querySelector('input[name="maxQueue"]');
  assert.equal(maxQueueInput.value, '8');
  maxQueueInput.value = '16';
  maxQueueInput.dispatchEvent({ type: 'input', target: maxQueueInput });

  const fireTimeout = (ms) => {
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.ms === ms) {
        if (!entry.interval) timers.delete(id);
        entry.fn();
        return true;
      }
    }
    return false;
  };

  // Trigger poll timer (5000ms)
  stateData.runtime.settings.maxQueue = 12;
  assert.equal(fireTimeout(5000), true, 'state polling timer must run every 5000ms');
  await flush();
  assert.equal(maxQueueInput.value, '16', 'background polling must preserve dirty user edits');

  // Save settings sends all 5 integers
  const settingsForm = doc.getElementById('settings-form');
  fetchCalls.length = 0;
  settingsForm.dispatchEvent({ type: 'submit', target: settingsForm });
  await flush();
  const settingsCall = fetchCalls.find((c) => c.url === 'api/settings');
  assert.ok(settingsCall, 'settings submit must POST api/settings');
  assert.equal(settingsCall.options.method, 'POST');
  assert.deepEqual(JSON.parse(settingsCall.options.body), {
    maxQueue: 16,
    maxSessions: 4,
    idleMinutes: 30,
    timeoutSeconds: 300,
    waitSeconds: 120,
  });

  // 4. Create key validates label, opens one-time secret dialog, and discards secret on close
  const createKeyForm = doc.getElementById('create-key-form');
  const keyLabelInput = doc.getElementById('new-key-label');
  fetchCalls.length = 0;
  keyLabelInput.value = '-invalid-start';
  createKeyForm.dispatchEvent({ type: 'submit', target: createKeyForm });
  await flush();
  assert.equal(fetchCalls.length, 0, 'invalid key label must fail client validation before POST');
  assert.equal(doc.getElementById('create-key-error').hidden, false);

  keyLabelInput.value = 'desktop-app_1';
  createKeyForm.dispatchEvent({ type: 'submit', target: createKeyForm });
  await flush();
  const secretDialog = doc.getElementById('secret-dialog');
  const secretTokenEl = doc.getElementById('secret-token-value');
  assert.equal(secretDialog.open, true, 'one-time secret dialog must open');
  assert.equal(secretTokenEl.textContent, 'agy-secret-one-time-token-123456');
  doc.getElementById('btn-copy-secret').click();
  await flush();
  assert.ok(copiedTexts.includes('agy-secret-one-time-token-123456'));
  secretDialog.close();
  assert.equal(secretTokenEl.textContent, '', 'one-time secret must be discarded from DOM on close');

  // 4b. Key disable / enable / permanent revoke (with confirm dialog) & close idle session (with confirm)
  fetchCalls.length = 0;
  const disableBtn = appsContainer.querySelector('[data-action="disable-key"]');
  assert.ok(disableBtn, 'active app must expose disable button');
  disableBtn.click();
  await flush();
  assert.ok(
    fetchCalls.some((c) => c.url === 'api/keys/disable' && c.options.method === 'POST' && JSON.parse(c.options.body).appId === 'app-top'),
    'disable must POST {appId} to api/keys/disable',
  );

  fetchCalls.length = 0;
  const enableBtn = appsContainer.querySelector('[data-action="enable-key"]');
  assert.ok(enableBtn, 'disabled app must expose enable button');
  enableBtn.click();
  await flush();
  assert.ok(
    fetchCalls.some((c) => c.url === 'api/keys/enable' && c.options.method === 'POST' && JSON.parse(c.options.body).appId === 'app-low'),
    'enable must POST {appId} to api/keys/enable',
  );

  fetchCalls.length = 0;
  const revokeBtn = appsContainer.querySelector('[data-action="revoke-key"]');
  assert.ok(revokeBtn, 'non-revoked app must expose permanent revoke button');
  assert.equal(revokeBtn.textContent, '永久撤销');
  revokeBtn.click();
  await flush();
  const confirmDialog = doc.getElementById('confirm-dialog');
  assert.equal(confirmDialog.open, true, 'permanent revoke must open confirm dialog first');
  assert.equal(fetchCalls.length, 0, 'revoke must not POST before confirmation');
  doc.getElementById('btn-confirm-ok').click();
  await flush();
  assert.ok(
    fetchCalls.some((c) => c.url === 'api/keys/revoke' && c.options.method === 'POST' && JSON.parse(c.options.body).appId === 'app-top'),
    'confirmed revoke must POST {appId} to api/keys/revoke',
  );

  fetchCalls.length = 0;
  const closeSessBtn = doc.getElementById('runtime-sessions-box').querySelector('[data-action="close-session"]');
  assert.ok(closeSessBtn, 'idle session must expose close button');
  closeSessBtn.click();
  await flush();
  assert.equal(confirmDialog.open, true, 'closing idle session must open confirm dialog first');
  assert.equal(fetchCalls.length, 0, 'session close must not POST before confirmation');
  doc.getElementById('btn-confirm-ok').click();
  await flush();
  assert.ok(
    fetchCalls.some((c) => c.url === 'api/sessions/close' && c.options.method === 'POST' && JSON.parse(c.options.body).id === 'sess-1'),
    'confirmed session close must POST {id} to api/sessions/close',
  );

  // 4c. Models copy + recent 50 log filters
  const modelChip = doc.getElementById('models-content').querySelector('.model-chip');
  assert.ok(modelChip, 'models list must render clickable model chips');
  modelChip.click();
  await flush();
  assert.ok(copiedTexts.includes('gemini-3-pro'), 'clicking model chip must copy model ID');

  const statusFilter = doc.getElementById('log-filter-status');
  statusFilter.value = 'timeout';
  statusFilter.dispatchEvent({ type: 'change', target: statusFilter });
  assert.equal(doc.getElementById('logs-tbody').children.length, 1, 'status filter must filter recent metadata logs');
  assert.ok(doc.getElementById('logs-tbody').textContent.includes('claude-sonnet'));

  // 4d. Visibility change pauses polling when hidden and resumes when visible
  doc.visibilityState = 'hidden';
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(
    [...timers.values()].some((t) => t.ms === 5000),
    false,
    'polling timer must stop when document becomes hidden',
  );
  fetchCalls.length = 0;
  doc.visibilityState = 'visible';
  doc.dispatchEvent({ type: 'visibilitychange' });
  await flush();
  assert.ok(
    fetchCalls.some((c) => c.url === 'api/state'),
    'becoming visible must resume state polling immediately',
  );

  // 5. Logout clears data and ignores stale in-flight state response (race safety)
  let resolveSlowPoll;
  nextStateResponder = () =>
    new Promise((resolve) => {
      resolveSlowPoll = () => resolve(jsonResponse(200, sampleState()));
    });
  const refreshBtn = doc.getElementById('btn-refresh-state');
  refreshBtn.click();
  await flush();

  const logoutBtn = doc.getElementById('btn-logout');
  logoutBtn.click();
  await flush();

  assert.equal(doc.getElementById('app-shell').hidden, true, 'logout must hide authenticated shell');
  assert.equal(doc.getElementById('login-view').hidden, false, 'logout must show login view');
  assert.equal(appsContainer.children.length, 0, 'logout must clear rendered operational data');
  for (const id of ['apps-summary', 'confirm-detail', 'toast']) {
    assert.equal(doc.getElementById(id).textContent, '', 'logout should clear ' + id);
  }

  // Now resolve the stale in-flight request from before logout
  resolveSlowPoll();
  await flush();
  assert.equal(appsContainer.children.length, 0, 'stale response after logout must be ignored');

  // 6. Re-login then handle 401 cleanly & graceful 503 unavailability for models/quota
  let failModelsAndQuota = false;
  const origMockFetch = sandbox.fetch;
  sandbox.fetch = async (url, options = {}) => {
    if (failModelsAndQuota && (url === 'api/models' || url === 'api/quota')) {
      fetchCalls.push({ url, options });
      return jsonResponse(503, { error: '上游暂时不可用' });
    }
    return origMockFetch(url, options);
  };

  failModelsAndQuota = true;
  tokenInput.value = 'adm-second-token';
  loginForm.dispatchEvent({ type: 'submit', target: loginForm });
  await flush();
  assert.equal(doc.getElementById('app-shell').hidden, false);
  assert.ok(doc.getElementById('models-content').textContent.includes('上游暂时不可用'));
  assert.ok(doc.getElementById('quota-content').textContent.includes('上游暂时不可用'));
  failModelsAndQuota = false;

  force401 = true;
  refreshBtn.click();
  await flush();
  assert.equal(doc.getElementById('app-shell').hidden, true, '401 must immediately return to login');
  assert.equal(doc.getElementById('login-view').hidden, false);
  const loginErr = doc.getElementById('login-error');
  assert.ok(loginErr.textContent.length > 0, '401 must show Chinese auth error message');
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function mutationUI() {
  const doc = createMiniDom(readAsset(HTML_PATH));
  const $ = (id) => doc.getElementById(id);
  const submit = (id) => $(id).dispatchEvent({ type: 'submit' });
  const posts = [];
  const settings = { maxQueue: 8, maxSessions: 4, idleMinutes: 30, timeoutSeconds: 300, waitSeconds: 120 };
  const state = { apps: [{ appId: 'one' }], runtime: { settings, sessions: [{ id: 'two' }] } };
  const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
  vm.runInNewContext(readAsset(JS_PATH), {
    document: doc, navigator: {}, AbortController, setTimeout() {}, clearTimeout() {},
    fetch(url, options) {
      if (options.method !== 'POST') return response(url === 'api/state' ? state : {});
      return new Promise((resolve) => {
        posts.push({ url, finish: (...args) => resolve(response(...args)) });
      });
    },
  });
  async function login() {
    $('login-token').value = 'test';
    submit('login-form');
    await settle();
  }
  await login();
  return { doc, $, submit, posts, settings, login };
}

test('throwing clipboard fallback clears and removes the temporary secret buffer', async () => {
  const { doc, $, submit, posts } = await mutationUI();
  $('new-key-label').value = 'first';
  submit('create-key-form');
  posts[0].finish({ token: 'test-copy' });
  await settle();
  let buffer, copied;
  doc.execCommand = () => {
    buffer = doc.querySelector('textarea');
    copied = buffer.value;
    throw new Error('copy blocked');
  };
  $('btn-copy-secret').click();
  await settle();
  assert.equal(copied, 'test-copy');
  assert.equal(buffer.value, '');
  assert.equal(doc.querySelector('textarea'), null);
});

test('key creation preserves a newer label but reveals the submitted key', async () => {
  const { $, submit, posts } = await mutationUI();
  const label = $('new-key-label');
  label.value = 'first';
  submit('create-key-form');
  label.value = 'second';
  label.dispatchEvent({ type: 'input' });
  posts[0].finish({ token: 'test-key' });
  await settle();
  assert.equal(label.value, 'second');
  assert.equal($('secret-app-label').textContent, 'first');
  assert.equal($('secret-token-value').textContent, 'test-key');
});

test('settings save and refresh preserve newer dirty edits until reset', async () => {
  const { doc, $, submit, posts, settings } = await mutationUI();
  const input = doc.querySelector('input[name="maxQueue"]');
  input.value = '12';
  input.dispatchEvent({ type: 'input' });
  submit('settings-form');
  input.value = '15';
  input.dispatchEvent({ type: 'input' });
  settings.maxQueue = 12;
  posts[0].finish({});
  await settle();
  assert.equal(input.value, '15');
  assert.equal($('settings-dirty-badge').hidden, false);
  $('btn-reset-settings').click();
  assert.equal(input.value, '12');
});

test('pending saves block duplicate submits and reset only within their login', async () => {
  const { $, submit, posts, login } = await mutationUI();
  const save = () => {
    $('new-key-label').value = 'first';
    submit('create-key-form');
    submit('settings-form');
  };
  const locked = (expected) => {
    for (const id of ['btn-create-key', 'btn-save-settings', 'btn-reset-settings']) {
      assert.equal($(id).disabled, expected, id);
    }
  };
  save();
  save();
  assert.deepEqual(posts.map((p) => p.url), ['api/keys', 'api/settings']);
  locked(true);
  $('btn-logout').click();
  await login();
  locked(false);
  save();
  posts[0].finish({ token: 'old' });
  posts[1].finish({});
  await settle();
  locked(true);
  assert.equal($('secret-dialog').open, false);
  posts[2].finish({}, 400);
  posts[3].finish({}, 400);
  await settle();
  locked(false);
});

for (const status of [200, 400]) {
  test(`dismissed confirmation HTTP ${status} cannot affect a newer confirmation`, async () => {
    const { doc, $, posts } = await mutationUI();
    const ok = $('btn-confirm-ok');
    doc.querySelector('[data-action="revoke-key"]').click();
    ok.click();
    $('btn-confirm-cancel').click();
    doc.querySelector('[data-action="close-session"]').click();
    ok.click();
    assert.deepEqual(posts.map((p) => p.url), ['api/keys/revoke', 'api/sessions/close']);
    posts[0].finish({ error: 'old error' }, status);
    await settle();
    assert.equal($('confirm-dialog').open, true);
    assert.equal($('confirm-error').hidden, true);
    assert.equal(ok.disabled, true);
    // Native close events may arrive after the dialog has reopened.
    $('confirm-dialog').dispatchEvent({ type: 'close' });
    posts[1].finish({});
    await settle();
    assert.equal($('confirm-dialog').open, false);
  });
}
