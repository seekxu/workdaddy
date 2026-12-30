'use strict';
// uid 越界写入拦截、非 /api 路由 Host 校验、请求体 JSON 解析与 WorkBuddy 凭据路径选择。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { isAllowedApiHost } = require('../../api-host.js');
const { applyWorkBuddyTarget } = require('../../profiles.js');
const target = require('../../workbuddy-target.js');
const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const UID_LITERAL = '/^[A-Za-z0-9_-]{1,128}$/';
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
function routeBlock(marker) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = daemon.match(new RegExp(`if \\(req\\.method === 'POST' && p === '${escaped}'\\) \\{[\\s\\S]*?\\n  \\}`));
  assert.ok(match, `${marker} 路由必须存在`);
  return match[0];
}
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir.replace(/\\/g, '/');
}
function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
}
test('uid 校验：切换账号与导入都在读写前拒绝越界 id', () => {
  const switchBlock = routeBlock('/api/switch');
  const guard = switchBlock.indexOf(`if (!${UID_LITERAL}.test(uid))`);
  assert.ok(guard >= 0 && guard < switchBlock.indexOf('beginRendererReloadPriority'), 'uid 校验必须在切换动作之前');
  assert.match(switchBlock.slice(guard), /json\(res, 400, \{ ok: false, error: 'uid 格式无效' \}\)/);
  const importBlock = routeBlock('/api/accounts/import');
  assert.ok(importBlock.split(`if (!${UID_LITERAL}.test(uid))`).length - 1 >= 2, '两条导入路径都要校验');
  assert.ok(importBlock.indexOf(`if (!${UID_LITERAL}.test(uid))`) < importBlock.indexOf('fs.writeFileSync(tmp, JSON.stringify(normalized)'));
  assert.deepEqual([UID_RE.test('../escape'), UID_RE.test('a/b'), UID_RE.test('ok-uid_1')], [false, false, true]);
});
test('非 /api 路由统一做 Host 校验并返回 403，Host 只放行 loopback', () => {
  const start = daemon.indexOf('function startServer()');
  const hostGuard = daemon.indexOf('if (!isAllowedApiHost(req.headers.host))', start);
  const apiEntry = daemon.indexOf("String(req.url || '').startsWith('/api/')", start);
  assert.ok(start >= 0 && hostGuard >= 0 && apiEntry > hostGuard, 'Host 校验必须早于 API 分发');
  const guardBlock = daemon.slice(hostGuard, hostGuard + 200);
  assert.match(guardBlock, /res\.writeHead\(403, \{ 'Content-Type': 'text\/plain; charset=utf-8' \}\)[\s\S]{0,80}res\.end\('forbidden'\)/);
  for (const host of ['127.0.0.1:47832', 'localhost:47832', '[::1]:47832', '::1']) assert.equal(isAllowedApiHost(host), true, host);
  for (const host of ['', 'evil.example.com', '127.0.0.1.evil.example:47832']) assert.equal(isAllowedApiHost(host), false, host);
});
test('自动推导 authFile：新位置（文件或 .migrated）优先，未迁移沿用旧路径', (t) => {
  const home = tempDir(t);
  const win = process.platform === 'win32';
  const localAppData = win ? tempDir(t) : undefined;
  const legacyBase = win ? path.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : path.posix.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const name = win ? 'workbuddy-desktop-workbuddy.info' : 'workbuddy-desktop.info';
  const options = win
    ? { binary: 'C:\\Apps\\WorkBuddy\\WorkBuddy.exe', profileId: 'workbuddy-cn', platform: 'win32', home, localAppData }
    : { binary: '/Applications/WorkBuddy.app/Contents/MacOS/Electron', profileId: 'workbuddy-cn', platform: 'darwin', home };
  const legacy = path.join(legacyBase, name);
  const migrated = path.join(home, '.workbuddy', 'auth', name);
  const authFile = () => target.buildTargetFromBinary(options).authFile;
  touch(legacy);
  assert.equal(authFile(), legacy, '未迁移沿用旧路径');
  touch(`${migrated}.migrated`);
  assert.equal(authFile(), migrated, '.migrated 标记优先新位置');
  touch(migrated);
  assert.equal(authFile(), migrated, '新位置有文件优先新位置');
});
test('自动推导 authFile：AI 端与 Linux 企业目标同样优先新位置', {
  skip: process.platform === 'win32' ? 'posix 路径分支在 Windows 主机由 win32 用例覆盖' : false,
}, (t) => {
  const home = tempDir(t);
  const migratedAi = path.posix.join(home, '.workbuddy-ai', 'auth', 'workbuddy-desktop-ai.info');
  touch(migratedAi);
  assert.equal(target.buildTargetFromBinary({ binary: '/Applications/WorkBuddy AI.app/Contents/MacOS/Electron', profileId: 'workbuddy-ai', platform: 'darwin', home }).authFile, migratedAi);
  const linuxRoot = tempDir(t);
  touch(path.posix.join(linuxRoot, 'auth', 'workbuddy-desktop.info'));
  assert.equal(target.buildTargetFromBinary({ binary: '/opt/WorkBuddy/workbuddy', clientType: 'enterprise', profileId: 'workbuddy-cn', platform: 'linux', home, xdgDataHome: tempDir(t), dataRoot: linuxRoot }).authFile, path.posix.join(linuxRoot, 'auth', 'workbuddy-desktop.info'));
});
test('显式配置的 authFile 不被自动推导覆盖', () => {
  const applied = applyWorkBuddyTarget(
    { authFile: '/default/new.info', kind: 'workbuddy', capabilities: {} },
    { configured: true, clientType: 'enterprise', binary: '/opt/WorkBuddy/workbuddy', authFile: '/custom/pinned.info' },
  );
  assert.equal(applied.authFile, '/custom/pinned.info');
});
function bodySandbox() {
  const bodyStart = daemon.indexOf('const MAX_READ_BODY_BYTES');
  const readStart = daemon.indexOf('function readBody(req) {', bodyStart);
  const readEnd = daemon.indexOf('\n}', readStart) + 2;
  const jsonStart = daemon.indexOf('function json(res, code, obj) {');
  const jsonEnd = daemon.indexOf('\n}', jsonStart) + 2;
  assert.ok(bodyStart >= 0 && readStart > bodyStart && jsonStart > 0 && jsonEnd > jsonStart);
  const sandbox = { Buffer, setImmediate };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(bodyStart, readEnd) + '\n' +
    daemon.slice(jsonStart, jsonEnd) + '\nthis.readBody = readBody; this.json = json;', sandbox);
  return sandbox;
}
async function readRaw(sandbox, raw) {
  const res = {
    writableEnded: false, destroyed: false, headersSent: false, status: 0, body: '',
    writeHead(code) { this.status = code; },
    end(body) { this.body = String(body || ''); this.writableEnded = true; },
  };
  const req = new EventEmitter();
  req.__wbsRes = res;
  const pending = sandbox.readBody(req);
  if (raw) req.emit('data', Buffer.from(raw));
  req.emit('end');
  return { pending, res };
}
test('请求体 JSON：非法返回 400 并覆盖后续 500，合法与空 body 不变', async () => {
  const sandbox = bodySandbox();
  const bad = await readRaw(sandbox, '{"maxAgeDays":');
  await assert.rejects(bad.pending, (error) => error.statusCode === 400);
  assert.equal(bad.res.__wbsInvalidJsonBody, true);
  sandbox.json(bad.res, 500, { ok: false, error: '内部错误' });
  assert.equal(bad.res.status, 400);
  assert.deepEqual(JSON.parse(bad.res.body), { ok: false, error: '请求体不是合法的 JSON' });
  const valid = await readRaw(sandbox, '{"maxAgeDays":7}');
  const empty = await readRaw(sandbox, '');
  assert.equal(JSON.stringify(await valid.pending), '{"maxAgeDays":7}');
  assert.equal(JSON.stringify(await empty.pending), '{}');
  assert.deepEqual([valid.res.__wbsInvalidJsonBody, empty.res.__wbsInvalidJsonBody], [undefined, undefined]);
});
test('relaunch.sh 的账号恢复默认凭据优先新位置', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', '..', 'relaunch.sh'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(script, /workbuddy_default_auth\(\)/);
  assert.match(script, /AUTH_DEFAULT="\$\(workbuddy_default_auth "\$HOME\/\.workbuddy" workbuddy-desktop\.info /);
  assert.match(script, /AUTH_DEFAULT="\$\(workbuddy_default_auth "\$HOME\/\.workbuddy-ai" workbuddy-desktop-ai\.info /);
  assert.doesNotMatch(script, /AUTH_DEFAULT="\$HOME\/Library\/Application Support\/CodeBuddyExtension\/Data\/Public\/auth\/workbuddy-desktop/);
});
test('恢复会话先断言账号身份，再解除删除标记', () => {
  const block = daemon.match(/p === '\/api\/sessions\/restore'[\s\S]*?return json\(res, 200, \{ ok: true, restored/);
  assert.ok(block, '恢复接口必须存在');
  const guardAt = block[0].indexOf('assertSessionAccountIdentity(row.user_id)');
  const updateAt = block[0].indexOf('UPDATE sessions SET deleted_at = NULL');
  assert.ok(guardAt >= 0, '恢复前必须断言会话归属账号，与删除/清理保持一致');
  assert.ok(guardAt < updateAt, '身份断言必须早于恢复写入');
});
