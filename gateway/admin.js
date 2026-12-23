import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isValidSettings } from './store.js';
import { extractBearerToken, sendJson, readJsonBody } from './http.js';

function authorized(req, file) {
  const token = extractBearerToken(req);
  if (!token || !/^admin_[\w-]{43}$/.test(token)) return false;
  try {
    const expected = readFileSync(file, 'utf8');
    return /^[a-f0-9]{64}$/.test(expected) &&
      timingSafeEqual(Buffer.from(expected, 'hex'), createHash('sha256').update(token).digest());
  } catch {
    return false; // No administrator provisioned, or owner revoked access.
  }
}

const assets = new Map([
  ['/admin/', ['index.html', 'text/html']],
  ['/admin/admin.js', ['admin.js', 'text/javascript']],
  ['/admin/admin.css', ['admin.css', 'text/css']],
]);

function localRequest(req) {
  const {host, origin, 'sec-fetch-site': site} = req.headers;
  if (!/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host)) return false;
  if (site && !['same-origin', 'none'].includes(site)) return false;
  // The browser-facing port may be the local end of a private SSH tunnel.
  return (req.method === 'GET' && origin === undefined) || origin === `http://${host}`;
}

export function createAdmin({ dataDir, store, runtime }) {
  const file = path.join(dataDir, 'admin.sha256');
  return async function admin(req, res, pathname) {
    const reply = (data, status = 200) => sendJson(req, res, status, data, {}, true);
    const fail = (status, error) => reply({ error }, status);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!localRequest(req)) return fail(403, '仅允许本机同源访问');
    if (req.method === 'GET' && pathname === '/admin') {
      res.writeHead(302, { Location: '/admin/' });
      return res.end();
    }
    if (req.method === 'GET' && assets.has(pathname)) {
      const [name, type] = assets.get(pathname);
      const content = readFileSync(new URL('./web/' + name, import.meta.url));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      return res.end(content);
    }
    if (!pathname.startsWith('/admin/api/')) return fail(404, '未找到资源');
    if (!authorized(req, file)) return fail(401, '管理令牌无效或已撤销');
    const route = pathname.slice('/admin/api/'.length);
    if (req.method === 'GET') {
      try {
        if (route === 'state') return reply({ ...store.adminStats(), runtime: runtime.snapshot() });
        if (route === 'models') return reply({models:await runtime.models()});
        if (route === 'quota') return reply(await runtime.quota());
      } catch {
        return fail(503, '暂时无法获取数据，请检查网关和 AGY 登录状态');
      }
      return fail(404, '接口不存在');
    }
    if (req.method !== 'POST') return fail(405, '不支持此方法');
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fail(415, '需要 JSON 请求');
    }
    let body;
    try {
      body = await readJsonBody(req, 8192);
    } catch (err) {
      return err.statusCode === 413 ? fail(413, '请求过大') : fail(400, 'JSON 格式错误');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, '参数错误');
    if (!authorized(req, file)) return fail(401, '管理令牌已失效');
    const single = key => Object.keys(body).length === 1 && typeof body[key] === 'string' && body[key].length > 0;
    if (route === 'keys') {
      if (!single('label')) return fail(400, '缺少应用名称或参数多余');
      try {
        return reply(store.issue(body.label));
      } catch (err) {
        if (err instanceof RangeError) return fail(400, '名称须以英文字母或数字开头，限 48 字符');
        return fail(500, '无法创建应用');
      }
    }
    if (['keys/disable', 'keys/enable', 'keys/revoke'].includes(route)) {
      if (!single('appId')) return fail(400, '需要应用 ID');
      const changed = route === 'keys/revoke' ? store.revoke(body.appId)
        : store.setDisabled(body.appId, route === 'keys/disable');
      if (!changed) return fail(404, '应用不存在或已永久撤销');
      if (route !== 'keys/enable') await runtime.closeApp(body.appId);
      return reply({ok:true});
    }
    if (route === 'sessions/close') {
      if (!single('id')) return fail(400, '需要会话标识');
      if (!await runtime.closeSession(body.id)) return fail(404, '会话已关闭或正在使用');
      return reply({ok:true});
    }
    if (route === 'settings') {
      if (!isValidSettings(body)) return fail(400, '请检查设置范围，只能提交五项整数参数');
      store.saveSettings(body);
      await runtime.configure(body);
      return reply({ok:true});
    }
    return fail(404, '接口不存在');
  };
}
