'use strict';

// 请求体上限、入口预检、Origin 白名单与本地接口鉴权：大包按真实路由放行，普通 API 超限 413。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const daemon = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const fakeResponse = () => ({
  writableEnded: false, headersSent: false, status: 0, body: '',
  writeHead(code) { this.status = code; this.headersSent = true; },
  end(body) { this.body = String(body || ''); this.writableEnded = true; },
});
function bodySandbox() {
  const start = daemon.indexOf('const MAX_READ_BODY_BYTES'), readStart = daemon.indexOf('function readBody(req)', start);
  const readEnd = daemon.indexOf('\n}', readStart) + 2;
  const jsonStart = daemon.indexOf('function json(res, code, obj) {');
  const jsonEnd = daemon.indexOf('\n}', jsonStart) + 2;
  assert.ok(start >= 0 && readStart > start && readEnd > readStart && jsonStart > 0 && jsonEnd > jsonStart);
  const sandbox = { Buffer, setImmediate };
  vm.createContext(sandbox);
  vm.runInContext(
    daemon.slice(start, readEnd) + '\n' + daemon.slice(jsonStart, jsonEnd) +
    '\nthis.readBody = readBody; this.bodyLimitForPath = bodyLimitForPath; this.rejectOversizedBody = rejectOversizedBody;' +
    '\nthis.MAX_API_BODY_BYTES = MAX_API_BODY_BYTES; this.MAX_READ_BODY_BYTES = MAX_READ_BODY_BYTES;',
    sandbox
  );
  return sandbox;
}
function runBodyPrecheck(sandbox, pathname, declaredBytes) {
  const start = daemon.indexOf("const declaredBodyBytes = Number(req.headers['content-length'] || 0);");
  const end = daemon.indexOf("\n  // 自定义头像 → 程序图标（ico/icns + 快捷方式/桌面条目）", start);
  assert.ok(start > 0 && end > start);
  const res = fakeResponse(), state = { destroyed: 0 };
  sandbox.p = pathname;
  sandbox.req = { headers: { 'content-length': String(declaredBytes) }, __wbsRes: res, destroy() { state.destroyed++; } };
  sandbox.res = res;
  vm.runInContext('(function (p, req, res) {\n' + daemon.slice(start, end) + '\n})(p, req, res);', sandbox);
  return { res, status: res.status, get destroyed() { return state.destroyed; } };
}
function originSandbox(profile) {
  const start = daemon.indexOf('const PRODUCT_ORIGIN_DOMAINS');
  const fnStart = daemon.indexOf('function isAllowedApiOrigin(origin) {');
  const fnEnd = daemon.indexOf('\n}', fnStart) + 2;
  assert.ok(start > 0 && fnStart > start && fnEnd > fnStart);
  const sandbox = { URL, PROFILE: profile };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, fnEnd) + '\nthis.isAllowedApiOrigin = isAllowedApiOrigin;', sandbox);
  return sandbox;
}
test('chunked 请求累计字节超限返回 413 并断开连接', async () => {
  const sandbox = bodySandbox();
  const res = fakeResponse();
  const req = new EventEmitter();
  req.__wbsRes = res;
  req.__wbsBodyLimit = 1024;
  let destroyed = 0;
  req.destroy = () => { destroyed++; };
  const pending = sandbox.readBody(req);
  pending.catch(() => {});
  req.emit('data', Buffer.alloc(700));
  req.emit('data', Buffer.alloc(700));
  await assert.rejects(pending, (error) => error.statusCode === 413);
  assert.equal(res.status, 413);
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: '请求体过大' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(destroyed, 1);
});
test('上传路由上限：会话导入 1GB、壁纸 16MB，其余 8MB', () => {
  const sandbox = bodySandbox();
  const MB = 1024 * 1024;
  assert.deepEqual([sandbox.MAX_API_BODY_BYTES, sandbox.MAX_READ_BODY_BYTES], [8 * MB, 1024 * MB]);
  for (const [pathname, expected] of [
    ['/api/status', 8 * MB], ['/api/sessions/import', 1024 * MB], ['/api/sessions/import/', 8 * MB],
    ['/api/custom-wallpapers', 16 * MB], ['/api/custom-wallpapers/', 8 * MB], ['/api/backup/import', 8 * MB],
  ]) assert.equal(sandbox.bodyLimitForPath(pathname), expected, pathname);
  assert.match(daemon, /req\.__wbsBodyLimit = bodyLimitForPath\(p\);/);
});
test('入口 content-length 预检按真实路由放行大请求，普通 API 返回 413', async () => {
  const sandbox = bodySandbox();
  const MB = 1024 * 1024;
  for (const [pathname, bytes] of [['/api/custom-wallpapers', 10 * MB], ['/api/sessions/import', 20 * MB]]) {
    const result = runBodyPrecheck(sandbox, pathname, bytes);
    assert.deepEqual([result.status, result.destroyed], [0, 0], pathname);
  }
  for (const pathname of ['/api/status', '/api/sessions/imports', '/api/backup/import']) {
    const result = runBodyPrecheck(sandbox, pathname, 9 * MB);
    assert.equal(result.status, 413, pathname);
    assert.deepEqual(JSON.parse(result.res.body), { ok: false, error: '请求体过大' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(result.destroyed, 1, pathname);
  }
});
test('413 先写完整响应，finish 之后才断开连接', async () => {
  const sandbox = bodySandbox();
  const res = new EventEmitter();
  let destroyed = 0;
  Object.assign(res, { writableEnded: false, headersSent: false, status: 0, body: '', writeHead(code) { this.status = code; this.headersSent = true; }, end(body) { this.body = String(body || ''); this.writableEnded = true; } });
  sandbox.rejectOversizedBody({ destroy() { destroyed++; } }, res);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([res.status, destroyed], [413, 0], '响应未 finish 不能提前断连');
  res.emit('finish');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(destroyed, 1);
});
test('本产品官方 Origin 与 loopback 放行，跨产品与伪造来源拒绝', () => {
  const cn = originSandbox({ id: 'workbuddy-cn', customTarget: false, apiHost: 'https://www.codebuddy.cn' });
  for (const [origin, expected] of [
    ['https://www.workbuddy.cn', true], ['https://accounts.workbuddy.cn', true], ['https://www.codebuddy.cn', false],
    ['https://www.workbuddy.ai', false], ['https://www.workbuddy.cn.evil.example', false],
    ['http://127.0.0.1:47821', true], ['http://localhost:47821', true], ['null', true], ['', true],
  ]) assert.equal(cn.isAllowedApiOrigin(origin), expected, origin);
  assert.equal(originSandbox({ id: 'codebuddy-cn', customTarget: false, apiHost: 'https://www.codebuddy.cn' }).isAllowedApiOrigin('https://www.codebuddy.cn'), true);
  assert.equal(originSandbox({ id: 'codebuddy-intl', customTarget: false, apiHost: 'https://www.codebuddy.ai' }).isAllowedApiOrigin('https://www.workbuddy.ai'), false);
  const custom = originSandbox({ id: 'workbuddy-cn', customTarget: true, apiHost: 'https://custom.example' });
  assert.deepEqual([custom.isAllowedApiOrigin('https://custom.example'), custom.isAllowedApiOrigin('https://www.workbuddy.cn')], [true, false]);
});
test('公开免 token 名单只含只读状态与 CLI 握手，写接口必须带 token 且校验来源', () => {
  const start = daemon.indexOf('const PUBLIC_API_PATHS = new Set(['), authEnd = daemon.indexOf('\n}', daemon.indexOf('function isApiRequestAuthorized(req, p)')) + 2;
  assert.ok(start > 0 && authEnd > start);
  const sandbox = { URL, Buffer, crypto: require('node:crypto'), PROFILE: { id: 'workbuddy-cn', customTarget: false, apiHost: 'https://www.workbuddy.cn' }, API_TOKEN: 'token-abc' };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, authEnd) + '\nthis.isApiRequestAuthorized = isApiRequestAuthorized; this.PUBLIC_API_PATHS = PUBLIC_API_PATHS;', sandbox);
  assert.deepEqual([...sandbox.PUBLIC_API_PATHS].sort(), ['/api/about', '/api/about/', '/api/cli/challenge', '/api/status', '/api/update-check', '/api/update-status']);
  assert.equal(sandbox.isApiRequestAuthorized({ method: 'GET', headers: {} }, '/api/cli/challenge'), true);
  assert.equal(sandbox.isApiRequestAuthorized({ method: 'GET', headers: {} }, '/api/cli/ping'), false);
  const token = { 'x-workdaddy-token': 'token-abc' };
  for (const [method, pathname] of [
    ['POST', '/api/sessions/recovery'], ['GET', '/api/sessions/recovery'], ['POST', '/api/sessions/connection'],
    ['POST', '/api/sessions/sync-settings'], ['POST', '/api/sessions/cleanup-empty'], ['POST', '/api/sessions/duplicates/prune'],
    ['POST', '/api/automations/session-retention'], ['POST', '/api/official-automations/run-now'], ['POST', '/api/client-temp'],
    ['POST', '/api/storage/client-temp/cleanup'], ['POST', '/api/storage/logs/cleanup'], ['POST', '/api/storage/backups/cleanup'],
  ]) {
    assert.deepEqual([
      sandbox.isApiRequestAuthorized({ method, headers: {} }, pathname),
      sandbox.isApiRequestAuthorized({ method, headers: token }, pathname),
      sandbox.isApiRequestAuthorized({ method, headers: { origin: 'https://evil.example', ...token } }, pathname),
    ], [false, true, false], pathname);
  }
});
