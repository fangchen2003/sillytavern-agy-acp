(function () {
  'use strict';

  const POLL_INTERVAL_MS = 5000;
  const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,47}$/;
  const SETTING_RULES = [
    { key: 'maxQueue', label: '最大排队数', min: 0, max: 64 },
    { key: 'maxSessions', label: '最大剧情缓存会话数', min: 1, max: 16 },
    { key: 'idleMinutes', label: '空闲会话回收（分钟）', min: 1, max: 1440 },
    { key: 'timeoutSeconds', label: '单次生成超时（秒）', min: 5, max: 1800 },
    { key: 'waitSeconds', label: '队列最长等待（秒）', min: 1, max: 1800 },
  ];

  // Auth & request lifecycle (kept strictly in closure memory)
  let authToken = null;
  let authEpoch = 0;
  let activeView = 'overview';
  let pollTimer = null;
  let stateSeq = 0;
  let modelsSeq = 0;
  let quotaSeq = 0;
  let stateInFlight = false;
  let loginInFlight = false;
  let toastTimer = null;
  const inFlightControllers = new Set();

  // Operational data cache
  let currentState = null;
  let currentModels = null;
  let modelsError = null;
  let modelsLoading = false;
  let modelsUpdatedAt = null;
  let currentQuota = null;
  let quotaError = null;
  let quotaLoading = false;
  let keyLabelRevision = 0;
  let settingsRevision = 0;
  let settingsDirty = false;
  let lastSyncedSettings = null;
  let revealedSecretToken = '';
  let pendingConfirmAction = null;
  let lastModelOptionsKey = '';
  let lastAppOptionsKey = '';

  const $ = (id) => document.getElementById(id);

  const els = {
    loginView: $('login-view'),
    loginForm: $('login-form'),
    loginToken: $('login-token'),
    loginError: $('login-error'),
    loginSubmit: $('btn-login-submit'),
    btnCopyCmd: $('btn-copy-cmd'),
    adminTokenCmd: $('admin-token-cmd'),

    appShell: $('app-shell'),
    connPill: $('conn-pill'),
    connPillText: $('conn-pill-text'),
    lastSyncTime: $('last-sync-time'),
    btnRefreshState: $('btn-refresh-state'),
    btnLogout: $('btn-logout'),

    pollErrorBanner: $('poll-error-banner'),
    pollErrorText: $('poll-error-text'),
    btnRetryPoll: $('btn-retry-poll'),

    navBadgeApps: $('nav-badge-apps'),
    navBadgeRuntime: $('nav-badge-runtime'),
    navBadgeLogs: $('nav-badge-logs'),

    kpiActiveValue: $('kpi-active-value'),
    kpiActiveSub: $('kpi-active-sub'),
    kpiQueueValue: $('kpi-queue-value'),
    kpiQueueSub: $('kpi-queue-sub'),
    kpiSessionsValue: $('kpi-sessions-value'),
    kpiSessionsSub: $('kpi-sessions-sub'),
    kpiTokensValue: $('kpi-tokens-value'),
    kpiTokensSub: $('kpi-tokens-sub'),

    overviewRuntimeBox: $('overview-runtime-box'),
    overviewRankingBox: $('overview-ranking-box'),

    quotaMeta: $('quota-meta'),
    quotaContent: $('quota-content'),
    btnRefreshQuota: $('btn-refresh-quota'),

    modelsMeta: $('models-meta'),
    modelsContent: $('models-content'),
    btnRefreshModels: $('btn-refresh-models'),

    createKeyForm: $('create-key-form'),
    newKeyLabel: $('new-key-label'),
    btnCreateKey: $('btn-create-key'),
    createKeyError: $('create-key-error'),
    appsSummary: $('apps-summary'),
    appsActionError: $('apps-action-error'),
    appsList: $('apps-list'),

    runtimeActiveBox: $('runtime-active-box'),
    runtimeQueueMeta: $('runtime-queue-meta'),
    runtimeQueueBox: $('runtime-queue-box'),
    runtimeSessionsMeta: $('runtime-sessions-meta'),
    runtimeSessionsBox: $('runtime-sessions-box'),

    logsCount: $('logs-count'),
    logFilterStatus: $('log-filter-status'),
    logFilterModel: $('log-filter-model'),
    logFilterApp: $('log-filter-app'),
    btnClearLogFilters: $('btn-clear-log-filters'),
    logsTbody: $('logs-tbody'),
    logsEmpty: $('logs-empty'),

    settingsForm: $('settings-form'),
    settingsDirtyBadge: $('settings-dirty-badge'),
    settingsSyncNotice: $('settings-sync-notice'),
    settingsError: $('settings-error'),
    btnResetSettings: $('btn-reset-settings'),
    btnSaveSettings: $('btn-save-settings'),

    secretDialog: $('secret-dialog'),
    secretAppLabel: $('secret-app-label'),
    secretAppId: $('secret-app-id'),
    secretTokenValue: $('secret-token-value'),
    btnCopySecret: $('btn-copy-secret'),
    btnCloseSecret: $('btn-close-secret'),
    btnSecretX: $('btn-secret-x'),

    confirmDialog: $('confirm-dialog'),
    confirmTitle: $('confirm-title'),
    confirmMessage: $('confirm-message'),
    confirmDetail: $('confirm-detail'),
    confirmError: $('confirm-error'),
    btnConfirmCancel: $('btn-confirm-cancel'),
    btnConfirmOk: $('btn-confirm-ok'),
    btnConfirmX: $('btn-confirm-x'),

    toast: $('toast'),
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showToast(message) {
    if (!els.toast) return;
    els.toast.textContent = String(message || '');
    els.toast.classList.add('is-visible');
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      els.toast.classList.remove('is-visible');
    }, 2200);
  }

  async function copyToClipboard(text, successMsg) {
    const value = String(text ?? '');
    if (!value) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        showToast(successMsg || '已复制');
        return true;
      }
    } catch {
      // Fallback below
    }
    const ta = document.createElement('textarea');
    try {
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-copy-buffer';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      if (ok) {
        showToast(successMsg || '已复制');
        return true;
      }
    } catch {
      // ignore
    } finally {
      ta.value = '';
      ta.remove();
    }
    showToast('复制失败，请手动选中复制');
    return false;
  }

  function safeNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function fmtInt(v) {
    return Math.round(safeNumber(v)).toLocaleString('zh-CN');
  }

  function fmtDurationMs(ms) {
    const n = safeNumber(ms);
    if (n < 1000) return Math.round(n) + 'ms';
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 2 : 1) + 's';
    const secs = Math.floor(n / 1000);
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m + 'm ' + s + 's';
  }

  function fmtElapsedSince(iso) {
    if (!iso) return '—';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '—';
    const diff = Math.max(0, Date.now() - ts);
    const secs = Math.floor(diff / 1000);
    if (secs < 60) return secs + ' 秒';
    const mins = Math.floor(secs / 60);
    if (mins < 60) return mins + ' 分 ' + (secs % 60) + ' 秒';
    const hours = Math.floor(mins / 60);
    return hours + ' 小时 ' + (mins % 60) + ' 分';
  }

  function fmtTimeShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return (
      pad(d.getMonth() + 1) +
      '-' +
      pad(d.getDate()) +
      ' ' +
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes()) +
      ':' +
      pad(d.getSeconds())
    );
  }

  function fmtClock(date) {
    const d = date instanceof Date ? date : new Date(date);
    if (!Number.isFinite(d.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function fmtResetCountdown(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const diff = ts - Date.now();
    if (diff <= 0) return '即将重置';
    const mins = Math.floor(diff / 60000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const remMins = mins % 60;
    if (days > 0) return days + '天' + hours + '小时后重置';
    if (hours > 0) return hours + '小时' + remMins + '分后重置';
    return Math.max(1, remMins) + '分钟后重置';
  }

  function fmtCacheRatio(cached, input) {
    const c = Math.max(0, safeNumber(cached));
    const i = Math.max(0, safeNumber(input));
    const base = fmtInt(c) + ' / ' + fmtInt(i);
    if (i <= 0) return base;
    const pct = Math.min(100, (c / i) * 100);
    return base + ' (' + pct.toFixed(1) + '%)';
  }

  function modeInfo(mode) {
    if (mode === 'story') return { label: '剧情', cls: 'badge-ok' };
    if (mode === 'background') return { label: '后台', cls: 'badge-info' };
    if (mode === 'stateless') return { label: '独立', cls: 'badge-muted' };
    return { label: mode ? String(mode) : '—', cls: 'badge-muted' };
  }

  function statusInfo(status) {
    if (status === 'ok') return { label: '成功', cls: 'badge-ok' };
    if (status === 'error') return { label: '失败', cls: 'badge-danger' };
    if (status === 'timeout') return { label: '超时', cls: 'badge-warn' };
    if (status === 'cancelled') return { label: '已取消', cls: 'badge-muted' };
    return { label: status ? String(status) : '未知', cls: 'badge-muted' };
  }

  function appStateInfo(app) {
    if (app.revokedAt) return { key: 'revoked', label: '已撤销', cls: 'badge-danger' };
    if (app.disabledAt) return { key: 'disabled', label: '已停用', cls: 'badge-warn' };
    return { key: 'active', label: '启用中', cls: 'badge-ok' };
  }

  function buildAppMap(apps) {
    const map = new Map();
    for (const app of Array.isArray(apps) ? apps : []) {
      if (app && typeof app.appId === 'string') {
        map.set(app.appId, app.label || app.appId);
      }
    }
    return map;
  }

  function resolveAppLabel(appMap, appId, fallbackLabel) {
    if (fallbackLabel) return String(fallbackLabel);
    if (appId && appMap.has(appId)) return String(appMap.get(appId));
    return appId ? String(appId) : '未知应用';
  }

  function sortAppsByUsage(apps) {
    return [...(Array.isArray(apps) ? apps : [])].sort((a, b) => {
      const diffTok = safeNumber(b.totalTokens) - safeNumber(a.totalTokens);
      if (diffTok !== 0) return diffTok;
      const diffReq = safeNumber(b.requests) - safeNumber(a.requests);
      if (diffReq !== 0) return diffReq;
      return String(a.label || '').localeCompare(String(b.label || ''));
    });
  }

  function extractErrorMessage(payload, status) {
    if (payload && typeof payload === 'object') {
      if (typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error.trim();
      }
      if (payload.error && typeof payload.error.message === 'string' && payload.error.message.trim()) {
        return payload.error.message.trim();
      }
    }
    if (status === 401) return '管理令牌无效或已过期，请重新输入。';
    if (status === 400) return '请求参数校验失败，请检查输入。';
    if (status === 404) return '请求的目标不存在或已失效。';
    if (status === 503) return '上游服务暂不可用，请稍后重试。';
    if (status >= 500) return '网关内部错误（HTTP ' + status + '）。';
    return '请求失败（HTTP ' + status + '）。';
  }

  function setAlert(box, message) {
    if (!box) return;
    if (message) {
      box.textContent = String(message);
      box.hidden = false;
    } else {
      box.textContent = '';
      box.hidden = true;
    }
  }

  function setConnStatus(ok, text) {
    if (!els.connPill || !els.connPillText) return;
    els.connPill.classList.toggle('status-ok', ok);
    els.connPill.classList.toggle('status-warn', !ok);
    els.connPillText.textContent = text;
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    if (!authToken || document.visibilityState !== 'visible') return;
    const epoch = authEpoch;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!authToken || epoch !== authEpoch || document.visibilityState !== 'visible') return;
      void fetchState({ background: true });
    }, POLL_INTERVAL_MS);
  }

  function abortAllInFlight() {
    for (const ctrl of [...inFlightControllers]) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    inFlightControllers.clear();
  }

  function discardSecretDialogData() {
    revealedSecretToken = '';
    if (els.secretTokenValue) els.secretTokenValue.textContent = '';
    if (els.secretAppLabel) els.secretAppLabel.textContent = '';
    if (els.secretAppId) els.secretAppId.textContent = '';
  }

  function closeDialogsSafely() {
    discardSecretDialogData();
    if (els.secretDialog && els.secretDialog.open) {
      els.secretDialog.close();
    }
    pendingConfirmAction = null;
    setAlert(els.confirmError, '');
    if (els.confirmDialog && els.confirmDialog.open) {
      els.confirmDialog.close();
    }
  }

  function clearRenderedData() {
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = null;
    if (els.toast) els.toast.classList.remove('is-visible');
    for (const node of [els.toast, els.appsSummary, els.confirmDetail, els.confirmMessage,
      els.runtimeQueueMeta, els.runtimeSessionsMeta, els.quotaMeta, els.modelsMeta, els.logsCount]) {
      if (node) node.textContent = '';
    }
    currentState = null;
    currentModels = null;
    modelsError = null;
    modelsLoading = false;
    modelsUpdatedAt = null;
    currentQuota = null;
    quotaError = null;
    quotaLoading = false;
    settingsDirty = false;
    lastSyncedSettings = null;
    lastModelOptionsKey = '';
    lastAppOptionsKey = '';

    if (els.overviewRuntimeBox) els.overviewRuntimeBox.replaceChildren();
    if (els.overviewRankingBox) els.overviewRankingBox.replaceChildren();
    if (els.quotaContent) els.quotaContent.replaceChildren();
    if (els.modelsContent) els.modelsContent.replaceChildren();
    if (els.appsList) els.appsList.replaceChildren();
    if (els.runtimeActiveBox) els.runtimeActiveBox.replaceChildren();
    if (els.runtimeQueueBox) els.runtimeQueueBox.replaceChildren();
    if (els.runtimeSessionsBox) els.runtimeSessionsBox.replaceChildren();
    if (els.logsTbody) els.logsTbody.replaceChildren();
    if (els.logsEmpty) els.logsEmpty.hidden = true;
    if (els.kpiActiveValue) els.kpiActiveValue.textContent = '空闲';
    if (els.kpiActiveSub) els.kpiActiveSub.textContent = '';
    if (els.kpiQueueValue) els.kpiQueueValue.textContent = '0 / 0';
    if (els.kpiQueueSub) els.kpiQueueSub.textContent = '';
    if (els.kpiSessionsValue) els.kpiSessionsValue.textContent = '0 / 0';
    if (els.kpiSessionsSub) els.kpiSessionsSub.textContent = '';
    if (els.kpiTokensValue) els.kpiTokensValue.textContent = '0';
    if (els.kpiTokensSub) els.kpiTokensSub.textContent = '';
    if (els.navBadgeApps) els.navBadgeApps.textContent = '0';
    if (els.navBadgeRuntime) els.navBadgeRuntime.textContent = '0';
    if (els.navBadgeLogs) els.navBadgeLogs.textContent = '0';
    if (els.lastSyncTime) els.lastSyncTime.textContent = '等待同步';
    if (els.newKeyLabel) els.newKeyLabel.value = '';
    if (els.btnCreateKey) els.btnCreateKey.disabled = false;
    setSettingsSaving(false);
    if (els.logFilterStatus) els.logFilterStatus.value = '';
    if (els.logFilterModel) {
      const opt = el('option', '', '全部模型');
      opt.value = '';
      els.logFilterModel.replaceChildren(opt);
      els.logFilterModel.value = '';
    }
    if (els.logFilterApp) {
      const opt = el('option', '', '全部应用');
      opt.value = '';
      els.logFilterApp.replaceChildren(opt);
      els.logFilterApp.value = '';
    }
    for (const rule of SETTING_RULES) {
      const input = els.settingsForm?.querySelector('input[name="' + rule.key + '"]');
      if (input) input.value = '';
    }
    if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = true;
    setAlert(els.settingsSyncNotice, '');
    setAlert(els.settingsError, '');
    setAlert(els.createKeyError, '');
    setAlert(els.appsActionError, '');
    if (els.pollErrorBanner) els.pollErrorBanner.hidden = true;
    if (els.pollErrorText) els.pollErrorText.textContent = '';
  }

  function logout(reasonMessage) {
    authEpoch += 1;
    authToken = null;
    stateInFlight = false;
    loginInFlight = false;
    stopPolling();
    abortAllInFlight();
    closeDialogsSafely();
    clearRenderedData();

    if (els.loginToken) els.loginToken.value = '';
    if (els.loginSubmit) els.loginSubmit.disabled = false;
    if (els.appShell) els.appShell.hidden = true;
    if (els.loginView) els.loginView.hidden = false;
    setAlert(els.loginError, reasonMessage || '');
    if (els.loginToken && typeof els.loginToken.focus === 'function') {
      els.loginToken.focus();
    }
  }

  async function apiFetch(path, { method = 'GET', body, tokenOverride } = {}) {
    const token = tokenOverride !== undefined ? tokenOverride : authToken;
    if (!token) {
      return { ok: false, stale: true, status: 401, error: '未登录' };
    }
    const reqEpoch = authEpoch;
    const ctrl = new AbortController();
    inFlightControllers.add(ctrl);

    const headers = {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json',
    };
    const fetchOpts = {
      method,
      headers,
      cache: 'no-store',
      credentials: 'omit',
      signal: ctrl.signal,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body ?? {});
    }

    try {
      const res = await fetch(path, fetchOpts);
      if (reqEpoch !== authEpoch) {
        return { ok: false, stale: true, status: res.status };
      }

      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (reqEpoch !== authEpoch) {
        return { ok: false, stale: true, status: res.status };
      }

      if (res.status === 401) {
        const msg = extractErrorMessage(data, 401);
        if (tokenOverride === undefined) {
          logout(msg);
        }
        return { ok: false, unauthorized: true, status: 401, error: msg };
      }

      if (!res.ok) {
        return { ok: false, status: res.status, error: extractErrorMessage(data, res.status) };
      }

      return { ok: true, status: res.status, data };
    } catch (err) {
      if (reqEpoch !== authEpoch || (err && err.name === 'AbortError')) {
        return { ok: false, stale: true, status: 0 };
      }
      return { ok: false, status: 0, error: '无法连接网关服务，请检查服务是否运行。' };
    } finally {
      inFlightControllers.delete(ctrl);
    }
  }

  function switchView(name) {
    activeView = name;
    for (const btn of document.querySelectorAll('[data-nav]')) {
      const isCurrent = btn.getAttribute('data-nav') === name;
      btn.classList.toggle('is-active', isCurrent);
      if (isCurrent) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    for (const sec of document.querySelectorAll('[data-view]')) {
      sec.hidden = sec.getAttribute('data-view') !== name;
    }
  }

  // ---------- Rendering ----------

  function renderProgress(value, max, levelClass) {
    const p = document.createElement('progress');
    p.className = 'meter' + (levelClass ? ' ' + levelClass : '');
    p.max = max;
    if (value !== null && Number.isFinite(value)) {
      const clamped = Math.max(0, Math.min(max, value));
      p.setAttribute('value', String(clamped));
      p.value = clamped;
      p.textContent = Math.round((clamped / max) * 100) + '%';
    } else {
      p.setAttribute('value', '0');
      p.value = 0;
      p.textContent = '--';
    }
    return p;
  }

  function renderActiveBox(container, active, appMap) {
    if (!container) return;
    if (!active) {
      container.replaceChildren(el('div', 'empty-state', '当前空闲，无正在执行的生成任务'));
      return;
    }
    const card = el('div', 'item-box item-box-active');
    const main = el('div', 'item-main');
    const titleRow = el('div', 'item-title-row');
    titleRow.append(
      el('span', 'badge badge-ok', '执行中'),
      el('span', 'item-title', resolveAppLabel(appMap, active.appId)),
    );
    const mode = modeInfo(active.sessionMode);
    titleRow.append(el('span', 'badge ' + mode.cls, mode.label));

    const meta = el('div', 'item-meta mono');
    meta.append(
      el('span', '', '模型：' + (active.model || '—')),
      el('span', '', '开始：' + fmtTimeShort(active.startedAt)),
      el('span', '', '已运行：' + fmtElapsedSince(active.startedAt)),
    );
    main.append(titleRow, meta);
    card.append(main);
    container.replaceChildren(card);
  }

  function renderQueueList(container, queue, appMap, maxItems) {
    if (!container) return;
    const list = Array.isArray(queue) ? queue : [];
    if (list.length === 0) {
      container.replaceChildren(el('div', 'empty-state', '当前等待队列为空'));
      return;
    }
    const frag = document.createDocumentFragment();
    const slice = maxItems ? list.slice(0, maxItems) : list;
    slice.forEach((item, idx) => {
      const row = el('div', 'item-box');
      const main = el('div', 'item-main');
      const titleRow = el('div', 'item-title-row');
      const mode = modeInfo(item.sessionMode);
      titleRow.append(
        el('span', 'rank-num mono', '#' + (idx + 1)),
        el('span', 'item-title', resolveAppLabel(appMap, item.appId)),
        el('span', 'badge ' + mode.cls, mode.label),
      );
      const meta = el('div', 'item-meta mono');
      meta.append(
        el('span', '', '入队：' + fmtTimeShort(item.queuedAt)),
        el('span', '', '已等待：' + fmtElapsedSince(item.queuedAt)),
      );
      main.append(titleRow, meta);
      row.append(main);
      frag.appendChild(row);
    });
    if (maxItems && list.length > maxItems) {
      frag.appendChild(el('div', 'muted', '还有 ' + (list.length - maxItems) + ' 个排队任务未展开'));
    }
    container.replaceChildren(frag);
  }

  function renderOverview(state, appMap, rankedApps) {
    const runtime = state.runtime || {};
    const active = runtime.active || null;
    const queue = Array.isArray(runtime.queue) ? runtime.queue : [];
    const sessions = Array.isArray(runtime.sessions) ? runtime.sessions : [];
    const settings = runtime.settings || {};

    // KPIs
    if (els.kpiActiveValue) {
      els.kpiActiveValue.textContent = active ? '执行中' : '空闲';
      els.kpiActiveValue.classList.toggle('is-accent', Boolean(active));
    }
    if (els.kpiActiveSub) {
      els.kpiActiveSub.textContent = active
        ? resolveAppLabel(appMap, active.appId) + ' · ' + (active.model || '未知模型')
        : '暂无进行中的生成任务';
    }

    if (els.kpiQueueValue) {
      els.kpiQueueValue.textContent = queue.length + ' / ' + safeNumber(settings.maxQueue);
    }
    if (els.kpiQueueSub) {
      els.kpiQueueSub.textContent =
        queue.length > 0
          ? '队首已等待 ' + fmtElapsedSince(queue[0].queuedAt)
          : safeNumber(settings.maxQueue) === 0
            ? '当前已禁止排队'
            : '队列空置，可直接响应';
    }

    if (els.kpiSessionsValue) {
      els.kpiSessionsValue.textContent = sessions.length + ' / ' + safeNumber(settings.maxSessions);
    }
    if (els.kpiSessionsSub) {
      els.kpiSessionsSub.textContent = '空闲 ' + safeNumber(settings.idleMinutes) + ' 分钟自动回收';
    }

    let totalReq = 0;
    let totalTok = 0;
    let totalInput = 0;
    let totalCached = 0;
    for (const app of rankedApps) {
      totalReq += safeNumber(app.requests);
      totalTok += safeNumber(app.totalTokens);
      totalInput += safeNumber(app.inputTokens);
      totalCached += safeNumber(app.cachedReadTokens);
    }
    if (els.kpiTokensValue) els.kpiTokensValue.textContent = fmtInt(totalTok);
    if (els.kpiTokensSub) {
      els.kpiTokensSub.textContent = fmtInt(totalReq) + ' 次请求 · 缓存 ' + fmtCacheRatio(totalCached, totalInput);
    }

    // Overview runtime snapshot
    if (els.overviewRuntimeBox) {
      const frag = document.createDocumentFragment();
      const activeWrap = el('div');
      renderActiveBox(activeWrap, active, appMap);
      frag.appendChild(activeWrap);

      if (queue.length > 0) {
        const qHead = el('div', 'field-label', '等待队列（' + queue.length + '）');
        const qWrap = el('div', 'stack-sm');
        renderQueueList(qWrap, queue, appMap, 4);
        frag.append(qHead, qWrap);
      }
      els.overviewRuntimeBox.replaceChildren(frag);
    }

    // Overview top ranking
    if (els.overviewRankingBox) {
      if (rankedApps.length === 0) {
        els.overviewRankingBox.replaceChildren(el('div', 'empty-state', '尚未签发任何应用密钥'));
      } else {
        const topTokens = Math.max(1, safeNumber(rankedApps[0].totalTokens));
        const frag = document.createDocumentFragment();
        rankedApps.slice(0, 5).forEach((app, idx) => {
          const item = el('div', 'rank-compact');
          const head = el('div', 'rank-compact-head');
          const left = el('div', 'app-ident');
          const st = appStateInfo(app);
          left.append(
            el('span', idx === 0 ? 'rank-num is-top mono' : 'rank-num mono', '#' + (idx + 1)),
            el('span', 'item-title', app.label || app.appId),
            el('span', 'badge ' + st.cls, st.label),
          );
          head.append(left, el('strong', 'mono', fmtInt(app.totalTokens) + ' tok'));

          const bar = renderProgress(
            safeNumber(app.totalTokens),
            topTokens,
            st.key === 'revoked' ? 'meter-slim meter-unknown' : 'meter-slim',
          );
          const sub = el('div', 'rank-compact-sub mono');
          sub.append(
            el('span', '', fmtInt(app.requests) + ' 次请求'),
            el('span', '', '缓存读取 / 输入：' + fmtCacheRatio(app.cachedReadTokens, app.inputTokens)),
          );
          item.append(head, bar, sub);
          frag.appendChild(item);
        });
        els.overviewRankingBox.replaceChildren(frag);
      }
    }
  }

  function restoreFocusByKey(container, focusKey) {
    if (!container || !focusKey) return;
    for (const candidate of container.querySelectorAll('[data-focus-key]')) {
      if (candidate.getAttribute('data-focus-key') === focusKey && typeof candidate.focus === 'function') {
        candidate.focus();
        return;
      }
    }
  }

  function currentFocusKeyWithin(container) {
    const active = document.activeElement;
    if (!active || !container || typeof active.getAttribute !== 'function') return '';
    const key = active.getAttribute('data-focus-key');
    if (!key) return '';
    let node = active;
    while (node) {
      if (node === container) return key;
      node = node.parentNode;
    }
    return '';
  }

  function renderApps(rankedApps) {
    let activeCount = 0;
    let disabledCount = 0;
    let revokedCount = 0;
    for (const app of rankedApps) {
      const st = appStateInfo(app);
      if (st.key === 'active') activeCount += 1;
      else if (st.key === 'disabled') disabledCount += 1;
      else revokedCount += 1;
    }

    if (els.navBadgeApps) els.navBadgeApps.textContent = String(rankedApps.length);
    if (els.appsSummary) {
      els.appsSummary.textContent =
        '共 ' +
        rankedApps.length +
        ' 个应用（启用 ' +
        activeCount +
        ' · 停用 ' +
        disabledCount +
        ' · 已撤销 ' +
        revokedCount +
        '），按总 Token 降序排列';
    }

    if (!els.appsList) return;
    if (rankedApps.length === 0) {
      els.appsList.replaceChildren(el('div', 'empty-state', '暂无应用密钥，请在上方签发第一个本地应用 Key'));
      return;
    }

    const prevFocusKey = currentFocusKeyWithin(els.appsList);
    const maxTokens = Math.max(1, safeNumber(rankedApps[0].totalTokens));
    const frag = document.createDocumentFragment();

    rankedApps.forEach((app, idx) => {
      const st = appStateInfo(app);
      const row = el('article', st.key === 'revoked' ? 'app-row is-revoked' : 'app-row');

      const top = el('div', 'app-row-top');
      const ident = el('div', 'app-ident');
      ident.append(
        el('span', idx === 0 ? 'rank-num is-top mono' : 'rank-num mono', '#' + (idx + 1)),
        el('span', 'app-label', app.label || app.appId),
        el('span', 'badge ' + st.cls, st.label),
        el('code', 'app-id-code mono', app.appId || ''),
      );

      const actions = el('div', 'app-actions');
      if (st.key === 'active') {
        const disableBtn = el('button', 'btn btn-warn btn-xs', '停用');
        disableBtn.type = 'button';
        disableBtn.setAttribute('data-action', 'disable-key');
        disableBtn.setAttribute('data-app-id', app.appId || '');
        disableBtn.setAttribute('data-focus-key', 'disable:' + (app.appId || ''));
        disableBtn.addEventListener('click', () => {
          void mutateKeyStatus('api/keys/disable', app.appId, disableBtn, '已停用应用：' + (app.label || app.appId));
        });

        const revokeBtn = el('button', 'btn btn-danger btn-xs', '永久撤销');
        revokeBtn.type = 'button';
        revokeBtn.setAttribute('data-action', 'revoke-key');
        revokeBtn.setAttribute('data-app-id', app.appId || '');
        revokeBtn.setAttribute('data-focus-key', 'revoke:' + (app.appId || ''));
        revokeBtn.addEventListener('click', () => openRevokeConfirm(app));
        actions.append(disableBtn, revokeBtn);
      } else if (st.key === 'disabled') {
        const enableBtn = el('button', 'btn btn-secondary btn-xs', '启用');
        enableBtn.type = 'button';
        enableBtn.setAttribute('data-action', 'enable-key');
        enableBtn.setAttribute('data-app-id', app.appId || '');
        enableBtn.setAttribute('data-focus-key', 'enable:' + (app.appId || ''));
        enableBtn.addEventListener('click', () => {
          void mutateKeyStatus('api/keys/enable', app.appId, enableBtn, '已重新启用：' + (app.label || app.appId));
        });

        const revokeBtn = el('button', 'btn btn-danger btn-xs', '永久撤销');
        revokeBtn.type = 'button';
        revokeBtn.setAttribute('data-action', 'revoke-key');
        revokeBtn.setAttribute('data-app-id', app.appId || '');
        revokeBtn.setAttribute('data-focus-key', 'revoke:' + (app.appId || ''));
        revokeBtn.addEventListener('click', () => openRevokeConfirm(app));
        actions.append(enableBtn, revokeBtn);
      } else {
        actions.append(el('span', 'badge badge-muted', '历史记录已保留'));
      }
      top.append(ident, actions);

      const metrics = el('div', 'app-metrics');
      const mTotal = el('div', 'metric-cell');
      mTotal.append(el('span', 'metric-k', '累计总 Token'), el('span', 'metric-v mono', fmtInt(app.totalTokens)));

      const mReq = el('div', 'metric-cell');
      mReq.append(el('span', 'metric-k', '执行请求数'), el('span', 'metric-v mono', fmtInt(app.requests)));

      const mIO = el('div', 'metric-cell');
      mIO.append(
        el('span', 'metric-k', '输入 / 输出 Token'),
        el('span', 'metric-v mono', fmtInt(app.inputTokens) + ' / ' + fmtInt(app.outputTokens)),
      );

      const mCache = el('div', 'metric-cell');
      mCache.append(
        el('span', 'metric-k', '缓存读取 / 输入 Token'),
        el('span', 'metric-v mono', fmtCacheRatio(app.cachedReadTokens, app.inputTokens)),
      );
      metrics.append(mTotal, mReq, mIO, mCache);

      const bar = renderProgress(
        safeNumber(app.totalTokens),
        maxTokens,
        st.key === 'revoked' ? 'meter-slim meter-unknown' : 'meter-slim',
      );

      const foot = el('div', 'item-meta mono');
      foot.append(el('span', '', '创建于 ' + fmtTimeShort(app.createdAt)));
      if (app.disabledAt) foot.append(el('span', '', '停用于 ' + fmtTimeShort(app.disabledAt)));
      if (app.revokedAt) foot.append(el('span', '', '撤销于 ' + fmtTimeShort(app.revokedAt)));

      row.append(top, metrics, bar, foot);
      frag.appendChild(row);
    });

    els.appsList.replaceChildren(frag);
    restoreFocusByKey(els.appsList, prevFocusKey);
  }

  function renderRuntime(state, appMap) {
    const runtime = state.runtime || {};
    const active = runtime.active || null;
    const queue = Array.isArray(runtime.queue) ? runtime.queue : [];
    const sessions = Array.isArray(runtime.sessions) ? runtime.sessions : [];
    const settings = runtime.settings || {};

    if (els.navBadgeRuntime) {
      els.navBadgeRuntime.textContent = String((active ? 1 : 0) + queue.length + sessions.length);
    }

    renderActiveBox(els.runtimeActiveBox, active, appMap);

    if (els.runtimeQueueMeta) {
      els.runtimeQueueMeta.textContent =
        '当前等待 ' + queue.length + ' / 上限 ' + safeNumber(settings.maxQueue) + ' · 最长等待 ' + safeNumber(settings.waitSeconds) + ' 秒';
    }
    renderQueueList(els.runtimeQueueBox, queue, appMap, 0);

    if (els.runtimeSessionsMeta) {
      els.runtimeSessionsMeta.textContent =
        '已缓存 ' +
        sessions.length +
        ' / 上限 ' +
        safeNumber(settings.maxSessions) +
        ' · 空闲 ' +
        safeNumber(settings.idleMinutes) +
        ' 分钟自动回收';
    }

    if (!els.runtimeSessionsBox) return;
    if (sessions.length === 0) {
      els.runtimeSessionsBox.replaceChildren(el('div', 'empty-state', '当前无空闲驻留的剧情缓存会话'));
      return;
    }

    const prevFocusKey = currentFocusKeyWithin(els.runtimeSessionsBox);
    const frag = document.createDocumentFragment();
    for (const sess of sessions) {
      const row = el('div', 'item-box');
      const main = el('div', 'item-main');
      const titleRow = el('div', 'item-title-row');
      titleRow.append(
        el('span', 'item-title mono', sess.model || '未知模型'),
        el('span', 'badge badge-ok', resolveAppLabel(appMap, sess.appId)),
        el('span', 'badge badge-muted mono', '轮次 ' + fmtInt(sess.turns)),
      );
      const meta = el('div', 'item-meta mono');
      meta.append(
        el('span', '', '会话 ID：' + (sess.id || '—')),
        el('span', '', '最近使用：' + fmtTimeShort(sess.lastUsedAt)),
        el('span', '', '已空闲：' + fmtElapsedSince(sess.lastUsedAt)),
      );
      main.append(titleRow, meta);

      const closeBtn = el('button', 'btn btn-danger btn-xs', '关闭会话');
      closeBtn.type = 'button';
      closeBtn.setAttribute('data-action', 'close-session');
      closeBtn.setAttribute('data-session-id', sess.id || '');
      closeBtn.setAttribute('data-focus-key', 'close-session:' + (sess.id || ''));
      closeBtn.addEventListener('click', () => openCloseSessionConfirm(sess, appMap));

      row.append(main, closeBtn);
      frag.appendChild(row);
    }
    els.runtimeSessionsBox.replaceChildren(frag);
    restoreFocusByKey(els.runtimeSessionsBox, prevFocusKey);
  }

  function syncSelectOptions(selectEl, defaultLabel, items, prevKey) {
    if (!selectEl) return prevKey;
    const key = items.map((x) => x.value + '\u0000' + x.label).join('\u0001');
    if (key === prevKey) return prevKey;

    const currentVal = selectEl.value;
    const frag = document.createDocumentFragment();
    const first = el('option', '', defaultLabel);
    first.value = '';
    frag.appendChild(first);
    for (const item of items) {
      const opt = el('option', '', item.label);
      opt.value = item.value;
      frag.appendChild(opt);
    }
    selectEl.replaceChildren(frag);
    if (currentVal && items.some((x) => x.value === currentVal)) {
      selectEl.value = currentVal;
    } else {
      selectEl.value = '';
    }
    return key;
  }

  function renderLogs(state, appMap) {
    const recent = Array.isArray(state?.recent) ? state.recent.slice(0, 50) : [];
    if (els.navBadgeLogs) els.navBadgeLogs.textContent = String(recent.length);

    // Sync filter options without disrupting focus/open dropdown if unchanged
    const modelSet = new Set();
    const appEntries = new Map();
    for (const [id, label] of appMap.entries()) {
      appEntries.set(id, label);
    }
    for (const item of recent) {
      if (item.model) modelSet.add(String(item.model));
      if (item.appId && !appEntries.has(item.appId)) {
        appEntries.set(item.appId, item.label || item.appId);
      }
    }

    const modelOptions = [...modelSet]
      .sort((a, b) => a.localeCompare(b))
      .map((m) => ({ value: m, label: m }));
    const appOptions = [...appEntries.entries()]
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
      .map(([id, label]) => ({ value: id, label: String(label) }));

    lastModelOptionsKey = syncSelectOptions(els.logFilterModel, '全部模型', modelOptions, lastModelOptionsKey);
    lastAppOptionsKey = syncSelectOptions(els.logFilterApp, '全部应用', appOptions, lastAppOptionsKey);

    const statusFilter = els.logFilterStatus ? els.logFilterStatus.value : '';
    const modelFilter = els.logFilterModel ? els.logFilterModel.value : '';
    const appFilter = els.logFilterApp ? els.logFilterApp.value : '';

    const filtered = recent.filter((item) => {
      if (statusFilter && item.status !== statusFilter) return false;
      if (modelFilter && item.model !== modelFilter) return false;
      if (appFilter && item.appId !== appFilter) return false;
      return true;
    });

    if (els.logsCount) {
      els.logsCount.textContent =
        '显示 ' + filtered.length + ' / ' + recent.length + ' 条最近元数据（不含对话正文）';
    }

    if (!els.logsTbody) return;
    if (filtered.length === 0) {
      els.logsTbody.replaceChildren();
      if (els.logsEmpty) els.logsEmpty.hidden = false;
      return;
    }
    if (els.logsEmpty) els.logsEmpty.hidden = true;

    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      const tr = el('tr');
      const mode = modeInfo(item.sessionMode);
      const st = statusInfo(item.status);

      const tdTime = el('td', 'mono', fmtTimeShort(item.createdAt));
      const tdApp = el('td', 'cell-wrap', resolveAppLabel(appMap, item.appId, item.label));
      const tdModel = el('td', 'mono cell-wrap', item.model || '—');

      const tdMode = el('td');
      tdMode.appendChild(el('span', 'badge ' + mode.cls, mode.label));

      const tdStatus = el('td');
      tdStatus.appendChild(el('span', 'badge ' + st.cls, st.label));

      const tdDur = el('td', 'num mono', fmtDurationMs(item.durationMs));
      const tdTot = el('td', 'num mono', fmtInt(item.totalTokens));
      const tdIO = el('td', 'num mono', fmtInt(item.inputTokens) + ' / ' + fmtInt(item.outputTokens));
      const tdCache = el('td', 'num mono', fmtCacheRatio(item.cachedReadTokens, item.inputTokens));

      tr.append(tdTime, tdApp, tdModel, tdMode, tdStatus, tdDur, tdTot, tdIO, tdCache);
      frag.appendChild(tr);
    }
    els.logsTbody.replaceChildren(frag);
  }

  function settingsEqual(a, b) {
    if (!a || !b) return false;
    return SETTING_RULES.every((r) => Number(a[r.key]) === Number(b[r.key]));
  }

  function fillSettingsInputs(settings) {
    if (!els.settingsForm || !settings) return;
    for (const rule of SETTING_RULES) {
      const input = els.settingsForm.querySelector('input[name="' + rule.key + '"]');
      if (input && settings[rule.key] !== undefined && settings[rule.key] !== null) {
        input.value = String(settings[rule.key]);
      }
    }
  }

  function syncSettingsFromState(settings) {
    if (!settings || typeof settings !== 'object') return;
    const prev = lastSyncedSettings;
    lastSyncedSettings = { ...settings };

    if (!settingsDirty) {
      fillSettingsInputs(settings);
      setAlert(els.settingsSyncNotice, '');
      if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = true;
      return;
    }

    if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = false;
    if (prev && !settingsEqual(prev, settings)) {
      setAlert(els.settingsSyncNotice, '检测到服务端运行设置已更新，当前保留你的未保存编辑；可点「还原当前值」同步最新配置。');
    }
  }

  function renderState(state) {
    currentState = state;
    const apps = Array.isArray(state?.apps) ? state.apps : [];
    const appMap = buildAppMap(apps);
    const rankedApps = sortAppsByUsage(apps);

    renderOverview(state, appMap, rankedApps);
    renderApps(rankedApps);
    renderRuntime(state, appMap);
    renderLogs(state, appMap);
    syncSettingsFromState(state?.runtime?.settings);
  }

  function renderQuota() {
    if (!els.quotaContent) return;
    if (els.btnRefreshQuota) els.btnRefreshQuota.disabled = quotaLoading;

    if (quotaLoading && !currentQuota) {
      if (els.quotaMeta) els.quotaMeta.textContent = '正在读取官方共享额度...';
      els.quotaContent.replaceChildren(el('div', 'empty-state', '正在读取官方额度数据...'));
      return;
    }

    if (quotaError && !currentQuota) {
      if (els.quotaMeta) els.quotaMeta.textContent = '当前额度暂不可用';
      const box = el('div', 'alert alert-warn', quotaError);
      els.quotaContent.replaceChildren(box);
      return;
    }

    const groups = Array.isArray(currentQuota?.groups) ? currentQuota.groups : [];
    if (els.quotaMeta) {
      const fetched = currentQuota?.fetchedAt ? '采集于 ' + fmtTimeShort(currentQuota.fetchedAt) : '暂无采集时间';
      els.quotaMeta.textContent = quotaError ? fetched + ' · 上次刷新失败' : fetched;
    }

    const frag = document.createDocumentFragment();
    if (quotaError) {
      frag.appendChild(el('div', 'alert alert-warn', '最近一次刷新失败：' + quotaError));
    }

    if (groups.length === 0) {
      frag.appendChild(el('div', 'empty-state', '暂无可展示的额度分组数据'));
      els.quotaContent.replaceChildren(frag);
      return;
    }

    for (const group of groups) {
      const gCard = el('div', 'quota-group');
      gCard.appendChild(el('div', 'quota-group-name', group.name || '默认分组'));
      const buckets = Array.isArray(group.buckets) ? group.buckets : [];
      if (buckets.length === 0) {
        gCard.appendChild(el('div', 'muted', '该分组暂无窗口数据'));
      } else {
        for (const bucket of buckets) {
          const bRow = el('div', 'bucket-item');
          const bHead = el('div', 'bucket-head');
          const labelWrap = el('div', 'bucket-label-wrap');
          const primaryName = bucket.name || bucket.window || '配额窗口';
          labelWrap.appendChild(el('span', '', primaryName));
          if (bucket.window && bucket.window !== primaryName) {
            labelWrap.appendChild(el('span', 'badge badge-muted mono', bucket.window));
          }

          const hasPct = typeof bucket.remainingPercent === 'number' && Number.isFinite(bucket.remainingPercent);
          const pct = hasPct ? Math.max(0, Math.min(100, bucket.remainingPercent)) : null;
          const pctText = hasPct ? Math.round(pct) + '%' : '--';
          bHead.append(labelWrap, el('strong', 'bucket-pct mono', pctText));

          let meterCls = 'meter-unknown';
          if (hasPct) {
            if (pct <= 15) meterCls = 'meter-danger';
            else if (pct <= 40) meterCls = 'meter-warn';
            else meterCls = '';
          }
          const bar = renderProgress(pct, 100, meterCls);

          bRow.append(bHead, bar);
          if (bucket.resetTime) {
            const cd = fmtResetCountdown(bucket.resetTime);
            const resetTxt = (cd ? cd + ' · ' : '重置时间：') + fmtTimeShort(bucket.resetTime);
            bRow.appendChild(el('div', 'bucket-reset mono', resetTxt));
          }
          gCard.appendChild(bRow);
        }
      }
      frag.appendChild(gCard);
    }

    els.quotaContent.replaceChildren(frag);
  }

  function renderModels() {
    if (!els.modelsContent) return;
    if (els.btnRefreshModels) els.btnRefreshModels.disabled = modelsLoading;

    if (modelsLoading && !currentModels) {
      if (els.modelsMeta) els.modelsMeta.textContent = '正在读取可用模型列表...';
      els.modelsContent.replaceChildren(el('div', 'empty-state', '正在读取模型目录...'));
      return;
    }

    if (modelsError && !currentModels) {
      if (els.modelsMeta) els.modelsMeta.textContent = '当前模型列表暂不可用';
      els.modelsContent.replaceChildren(el('div', 'alert alert-warn', modelsError));
      return;
    }

    const list = Array.isArray(currentModels) ? currentModels : [];
    if (els.modelsMeta) {
      const timeStr = modelsUpdatedAt ? ' · 更新于 ' + fmtClock(modelsUpdatedAt) : '';
      els.modelsMeta.textContent =
        '共 ' + list.length + ' 个模型，点击即可复制名称' + timeStr + (modelsError ? ' · 上次刷新失败' : '');
    }

    const frag = document.createDocumentFragment();
    if (modelsError) {
      frag.appendChild(el('div', 'alert alert-warn', '最近一次刷新失败：' + modelsError));
    }

    if (list.length === 0) {
      frag.appendChild(el('div', 'empty-state', '上游未返回可用模型'));
      els.modelsContent.replaceChildren(frag);
      return;
    }

    for (const modelId of list) {
      const chip = el('button', 'model-chip');
      chip.type = 'button';
      chip.append(el('span', '', String(modelId)), el('span', 'model-chip-tag', '复制'));
      chip.addEventListener('click', () => {
        void copyToClipboard(String(modelId), '已复制模型名：' + modelId);
      });
      frag.appendChild(chip);
    }

    els.modelsContent.replaceChildren(frag);
  }

  // ---------- Data Loaders ----------

  async function fetchState({ background = false } = {}) {
    if (!authToken) return false;
    if (background && stateInFlight) return false;

    const seq = ++stateSeq;
    stateInFlight = true;
    if (!background && els.btnRefreshState) els.btnRefreshState.disabled = true;

    try {
      const res = await apiFetch('api/state');
      if (res.stale || seq !== stateSeq || !authToken) return false;

      if (!res.ok) {
        if (!res.unauthorized) {
          setConnStatus(false, '同步异常');
          if (els.pollErrorText) els.pollErrorText.textContent = '状态同步失败：' + res.error;
          if (els.pollErrorBanner) els.pollErrorBanner.hidden = false;
        }
        return false;
      }

      setConnStatus(true, '实时同步');
      if (els.pollErrorBanner) els.pollErrorBanner.hidden = true;
      if (els.pollErrorText) els.pollErrorText.textContent = '';
      if (els.lastSyncTime) els.lastSyncTime.textContent = '更新于 ' + fmtClock(new Date());

      renderState(res.data || {});
      return true;
    } finally {
      if (seq === stateSeq) {
        stateInFlight = false;
        if (els.btnRefreshState) els.btnRefreshState.disabled = false;
        if (authToken) scheduleNextPoll();
      }
    }
  }

  async function fetchModels({ manual = false } = {}) {
    if (!authToken) return;
    const seq = ++modelsSeq;
    modelsLoading = true;
    renderModels();

    const res = await apiFetch('api/models');
    if (res.stale || seq !== modelsSeq || !authToken) return;

    modelsLoading = false;
    if (!res.ok) {
      if (!res.unauthorized) {
        modelsError = res.error || '模型列表暂不可用';
        renderModels();
        if (manual) showToast('刷新模型失败：' + modelsError);
      }
      return;
    }

    modelsError = null;
    currentModels = Array.isArray(res.data?.models) ? res.data.models.map(String) : [];
    modelsUpdatedAt = new Date();
    renderModels();
    if (manual) showToast('已刷新模型列表（共 ' + currentModels.length + ' 个）');
  }

  async function fetchQuota({ manual = false } = {}) {
    if (!authToken) return;
    const seq = ++quotaSeq;
    quotaLoading = true;
    renderQuota();

    const res = await apiFetch('api/quota');
    if (res.stale || seq !== quotaSeq || !authToken) return;

    quotaLoading = false;
    if (!res.ok) {
      if (!res.unauthorized) {
        quotaError = res.error || '官方额度暂不可用';
        renderQuota();
        if (manual) showToast('刷新额度失败：' + quotaError);
      }
      return;
    }

    quotaError = null;
    currentQuota = res.data || { fetchedAt: null, groups: [] };
    renderQuota();
    if (manual) showToast('官方额度已刷新');
  }

  // ---------- Mutations & Dialogs ----------

  function openSecretDialog(label, appId, token) {
    revealedSecretToken = String(token || '');
    if (els.secretAppLabel) els.secretAppLabel.textContent = String(label || '');
    if (els.secretAppId) els.secretAppId.textContent = String(appId || '');
    if (els.secretTokenValue) els.secretTokenValue.textContent = revealedSecretToken;
    if (els.secretDialog && typeof els.secretDialog.showModal === 'function') {
      els.secretDialog.showModal();
    }
  }

  function openConfirmDialog({ title, message, detail, confirmText, onConfirm }) {
    pendingConfirmAction = onConfirm;
    if (els.confirmTitle) els.confirmTitle.textContent = title;
    if (els.confirmMessage) els.confirmMessage.textContent = message;
    if (els.confirmDetail) {
      if (detail) {
        els.confirmDetail.textContent = detail;
        els.confirmDetail.hidden = false;
      } else {
        els.confirmDetail.textContent = '';
        els.confirmDetail.hidden = true;
      }
    }
    if (els.btnConfirmOk) {
      els.btnConfirmOk.textContent = confirmText || '确认';
      els.btnConfirmOk.disabled = false;
    }
    setAlert(els.confirmError, '');
    if (els.confirmDialog && typeof els.confirmDialog.showModal === 'function') {
      els.confirmDialog.showModal();
    }
  }

  function openRevokeConfirm(app) {
    openConfirmDialog({
      title: '确认永久撤销应用密钥',
      message: '永久撤销后该密钥立即失效且无法恢复，正在排队的请求将在执行前拒绝；该应用的历史用量统计会继续保留。',
      detail: '应用：' + (app.label || app.appId) + ' (' + app.appId + ')',
      confirmText: '确认永久撤销',
      onConfirm: async () => {
        const res = await apiFetch('api/keys/revoke', {
          method: 'POST',
          body: { appId: app.appId },
        });
        if (res.stale || res.unauthorized) return { close: true };
        if (!res.ok) return { error: res.error };
        showToast('已永久撤销应用密钥：' + (app.label || app.appId));
        void fetchState({ background: false });
        return { close: true };
      },
    });
  }

  function openCloseSessionConfirm(sess, appMap) {
    openConfirmDialog({
      title: '确认关闭空闲剧情会话',
      message: '关闭后将释放该驻留 ACP 子进程；下次同一会话继续对话时会自动重建并全量发送上下文。',
      detail:
        '应用：' +
        resolveAppLabel(appMap, sess.appId) +
        ' · 模型：' +
        (sess.model || '—') +
        ' · 轮次：' +
        fmtInt(sess.turns) +
        ' · ID：' +
        (sess.id || '—'),
      confirmText: '确认关闭会话',
      onConfirm: async () => {
        const res = await apiFetch('api/sessions/close', {
          method: 'POST',
          body: { id: sess.id },
        });
        if (res.stale || res.unauthorized) return { close: true };
        if (!res.ok) return { error: res.error };
        showToast('已关闭空闲会话');
        void fetchState({ background: false });
        return { close: true };
      },
    });
  }

  async function mutateKeyStatus(endpoint, appId, triggerBtn, successMsg) {
    setAlert(els.appsActionError, '');
    if (triggerBtn) triggerBtn.disabled = true;
    const res = await apiFetch(endpoint, { method: 'POST', body: { appId } });
    if (triggerBtn) triggerBtn.disabled = false;
    if (res.stale || res.unauthorized) return;
    if (!res.ok) {
      setAlert(els.appsActionError, res.error);
      return;
    }
    showToast(successMsg);
    void fetchState({ background: false });
  }

  async function handleLoginSubmit(ev) {
    ev.preventDefault();
    if (loginInFlight) return;

    const raw = els.loginToken ? els.loginToken.value.trim() : '';
    if (!raw) {
      setAlert(els.loginError, '请输入管理令牌。');
      return;
    }

    loginInFlight = true;
    setAlert(els.loginError, '');
    if (els.loginSubmit) els.loginSubmit.disabled = true;

    const res = await apiFetch('api/state', { method: 'GET', tokenOverride: raw });
    loginInFlight = false;
    if (els.loginSubmit) els.loginSubmit.disabled = false;

    if (res.stale) return;
    if (!res.ok) {
      setAlert(els.loginError, res.error || '管理令牌验证失败。');
      return;
    }

    // Success: store token in closure memory only, immediately clear DOM input
    authEpoch += 1;
    authToken = raw;
    if (els.loginToken) els.loginToken.value = '';
    setAlert(els.loginError, '');

    if (els.loginView) els.loginView.hidden = true;
    if (els.appShell) els.appShell.hidden = false;
    switchView('overview');

    setConnStatus(true, '实时同步');
    if (els.lastSyncTime) els.lastSyncTime.textContent = '更新于 ' + fmtClock(new Date());
    renderState(res.data || {});
    scheduleNextPoll();

    // Load models and quota once on login (plus manual refresh buttons)
    void fetchModels({ manual: false });
    void fetchQuota({ manual: false });
  }

  async function handleCreateKeySubmit(ev) {
    ev.preventDefault();
    if (!authToken || els.btnCreateKey?.disabled) return;
    setAlert(els.createKeyError, '');
    const label = els.newKeyLabel ? els.newKeyLabel.value.trim() : '';
    if (!LABEL_RE.test(label)) {
      setAlert(
        els.createKeyError,
        '应用标签格式不正确：须以 ASCII 字母或数字开头，仅允许字母、数字、空格、.、_、-，长度 1–48。',
      );
      return;
    }

    const epoch = authEpoch;
    const revision = keyLabelRevision;
    if (els.btnCreateKey) els.btnCreateKey.disabled = true;
    const res = await apiFetch('api/keys', { method: 'POST', body: { label } });
    if (epoch !== authEpoch) return;
    if (els.btnCreateKey) els.btnCreateKey.disabled = false;
    if (res.stale || res.unauthorized) return;

    if (!res.ok) {
      setAlert(els.createKeyError, res.error);
      return;
    }

    if (els.newKeyLabel && revision === keyLabelRevision) els.newKeyLabel.value = '';
    openSecretDialog(label, res.data?.appId || '', res.data?.token || '');
    void fetchState({ background: false });
  }

  function setSettingsSaving(saving) {
    if (els.btnSaveSettings) els.btnSaveSettings.disabled = saving;
    if (els.btnResetSettings) els.btnResetSettings.disabled = saving;
  }

  async function handleSettingsSubmit(ev) {
    ev.preventDefault();
    if (!authToken || els.btnSaveSettings?.disabled) return;
    setAlert(els.settingsError, '');
    if (!els.settingsForm) return;

    const payload = {};
    for (const rule of SETTING_RULES) {
      const input = els.settingsForm.querySelector('input[name="' + rule.key + '"]');
      const raw = input ? String(input.value).trim() : '';
      if (!/^-?\d+$/.test(raw)) {
        setAlert(els.settingsError, rule.label + '必须为整数（范围 ' + rule.min + '–' + rule.max + '）。');
        return;
      }
      const num = Number(raw);
      if (!Number.isSafeInteger(num) || num < rule.min || num > rule.max) {
        setAlert(els.settingsError, rule.label + '超出允许范围（' + rule.min + '–' + rule.max + '）。');
        return;
      }
      payload[rule.key] = num;
    }

    const epoch = authEpoch;
    const revision = settingsRevision;
    setSettingsSaving(true);
    const res = await apiFetch('api/settings', { method: 'POST', body: payload });
    if (epoch !== authEpoch) return;
    setSettingsSaving(false);
    if (res.stale || res.unauthorized) return;

    if (!res.ok) {
      setAlert(els.settingsError, res.error);
      return;
    }

    lastSyncedSettings = { ...payload };
    if (revision === settingsRevision) {
      settingsDirty = false;
      if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = true;
      setAlert(els.settingsSyncNotice, '');
    }
    showToast('运行设置已保存');
    void fetchState({ background: false });
  }

  // ---------- Event Wiring ----------

  if (els.loginForm) els.loginForm.addEventListener('submit', handleLoginSubmit);

  if (els.btnCopyCmd) {
    els.btnCopyCmd.addEventListener('click', () => {
      void copyToClipboard(els.adminTokenCmd?.textContent || 'node gateway/admin-token.js', '已复制命令');
    });
  }

  if (els.btnLogout) {
    els.btnLogout.addEventListener('click', () => logout(''));
  }

  if (els.btnRefreshState) {
    els.btnRefreshState.addEventListener('click', () => {
      void fetchState({ background: false });
    });
  }

  if (els.btnRetryPoll) {
    els.btnRetryPoll.addEventListener('click', () => {
      void fetchState({ background: false });
    });
  }

  if (els.btnRefreshQuota) {
    els.btnRefreshQuota.addEventListener('click', () => {
      void fetchQuota({ manual: true });
    });
  }

  if (els.btnRefreshModels) {
    els.btnRefreshModels.addEventListener('click', () => {
      void fetchModels({ manual: true });
    });
  }

  for (const navBtn of document.querySelectorAll('[data-nav]')) {
    navBtn.addEventListener('click', () => {
      const target = navBtn.getAttribute('data-nav');
      if (target) switchView(target);
    });
  }

  for (const jumpBtn of document.querySelectorAll('[data-jump]')) {
    jumpBtn.addEventListener('click', () => {
      const target = jumpBtn.getAttribute('data-jump');
      if (target) switchView(target);
    });
  }

  if (els.createKeyForm) {
    els.createKeyForm.addEventListener('submit', handleCreateKeySubmit);
    els.newKeyLabel?.addEventListener('input', () => { keyLabelRevision += 1; });
  }

  for (const filterEl of [els.logFilterStatus, els.logFilterModel, els.logFilterApp]) {
    if (filterEl) {
      filterEl.addEventListener('change', () => {
        if (currentState) renderLogs(currentState, buildAppMap(currentState.apps));
      });
    }
  }

  if (els.btnClearLogFilters) {
    els.btnClearLogFilters.addEventListener('click', () => {
      if (els.logFilterStatus) els.logFilterStatus.value = '';
      if (els.logFilterModel) els.logFilterModel.value = '';
      if (els.logFilterApp) els.logFilterApp.value = '';
      if (currentState) renderLogs(currentState, buildAppMap(currentState.apps));
    });
  }

  if (els.settingsForm) {
    els.settingsForm.addEventListener('submit', handleSettingsSubmit);
    for (const rule of SETTING_RULES) {
      const input = els.settingsForm.querySelector('input[name="' + rule.key + '"]');
      if (input) {
        input.addEventListener('input', () => {
          settingsRevision += 1;
          settingsDirty = true;
          if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = false;
          setAlert(els.settingsError, '');
        });
      }
    }
  }

  if (els.btnResetSettings) {
    els.btnResetSettings.addEventListener('click', () => {
      settingsDirty = false;
      if (els.settingsDirtyBadge) els.settingsDirtyBadge.hidden = true;
      setAlert(els.settingsSyncNotice, '');
      setAlert(els.settingsError, '');
      if (lastSyncedSettings) fillSettingsInputs(lastSyncedSettings);
      showToast('已还原为网关当前配置');
    });
  }

  // Secret dialog wiring: always discard secret on close
  if (els.secretDialog) {
    els.secretDialog.addEventListener('close', discardSecretDialogData);
  }
  if (els.btnCopySecret) {
    els.btnCopySecret.addEventListener('click', () => {
      void copyToClipboard(revealedSecretToken, '已复制新应用密钥');
    });
  }
  if (els.btnCloseSecret) {
    els.btnCloseSecret.addEventListener('click', () => {
      discardSecretDialogData();
      if (els.secretDialog && els.secretDialog.open) els.secretDialog.close();
    });
  }
  if (els.btnSecretX) {
    els.btnSecretX.addEventListener('click', () => {
      discardSecretDialogData();
      if (els.secretDialog && els.secretDialog.open) els.secretDialog.close();
    });
  }

  // Confirm dialog wiring
  function closeConfirm() {
    pendingConfirmAction = null;
    setAlert(els.confirmError, '');
    if (els.confirmDialog && els.confirmDialog.open) els.confirmDialog.close();
  }
  if (els.confirmDialog) {
    els.confirmDialog.addEventListener('close', () => {
      if (els.confirmDialog.open) return;
      pendingConfirmAction = null;
      setAlert(els.confirmError, '');
    });
  }
  if (els.btnConfirmCancel) els.btnConfirmCancel.addEventListener('click', closeConfirm);
  if (els.btnConfirmX) els.btnConfirmX.addEventListener('click', closeConfirm);
  if (els.btnConfirmOk) {
    els.btnConfirmOk.addEventListener('click', async () => {
      if (typeof pendingConfirmAction !== 'function') return;
      const action = pendingConfirmAction;
      els.btnConfirmOk.disabled = true;
      setAlert(els.confirmError, '');
      const result = await action();
      if (pendingConfirmAction !== action || !els.confirmDialog?.open) return;
      if (els.btnConfirmOk) els.btnConfirmOk.disabled = false;
      if (result && result.error) {
        setAlert(els.confirmError, result.error);
        return;
      }
      if (result && result.close) {
        closeConfirm();
      }
    });
  }

  // Visibility-aware 5s polling
  document.addEventListener('visibilitychange', () => {
    if (!authToken) return;
    if (document.visibilityState === 'visible') {
      void fetchState({ background: true });
    } else {
      stopPolling();
    }
  });
})();
