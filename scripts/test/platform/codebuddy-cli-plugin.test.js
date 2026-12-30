'use strict';

// 官方 CodeBuddy CLI 插件：清单沙盒约束、安装更新、hooks 接线、桥接格式化与切号同步。
const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const scriptsDir = path.join(__dirname, '..', '..');
const rootDir = path.join(scriptsDir, '..');
const pluginDir = path.join(scriptsDir, 'codebuddy-cli-plugin');
const installer = require('../../codebuddy-cli-plugin-install.js');
const bridge = require('../../codebuddy-cli-bridge.js');
const profiles = require('../../profiles.js');
function readPluginJson(relative) { return JSON.parse(fs.readFileSync(path.join(pluginDir, relative), 'utf8')); }
function tempDir(t, prefix) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function sampleAccount(overrides = {}) { return Object.assign({ uid: 'u1', nickname: '小明', phone: '13800000001', credits: 15.75, creditUnlimited: false, creditsStale: false, creditSegments: [], modelRateLimits: [], authRejected: false }, overrides); }
async function listen(server, t) { await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise((resolve) => server.close(resolve))); return server.address().port; }

test('插件清单齐全，hooks 只用 $ host API 不依赖 Node 模块', () => {
  const pkg = readPluginJson('package.json');
  const manifest = readPluginJson('.codebuddy-plugin/plugin.json');
  assert.equal(pkg.name, 'workdaddy'); assert.equal(manifest.version, pkg.version);
  assert.deepEqual(readPluginJson('hooks/hooks.json').modules, ['./index.js']);
  for (const file of profiles.BUILD_PLUGIN_FILES) assert.ok(fs.existsSync(path.join(scriptsDir, file)), file);
  const source = fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8');
  assert.ok(source.includes("const PLUGIN_VERSION = '" + pkg.version + "'"));
  const code = source.split(/\r?\n/).filter((line) => { const t = line.trim(); return t && !/^(\/\/|\*|\/\*)/.test(t); }).join('\n');
  assert.doesNotMatch(code, /\brequire\s*\(|(^|\n)\s*import\s+|\bfrom\s+['"]|(^|[^.\w])(process|Buffer)\.|node:/);
  assert.match(code, /export function register\(on\)/); assert.match(code, /\$\.command\.register\(/);
  assert.match(code, /WorkDaddy 命令注册失败/); assert.match(code, /WDD_AUTO_CHECKIN|WDD_AUTO_UPDATE/); assert.doesNotMatch(code, /--profile/);
});
test('安装器：隔离配置目录安装、保留其它插件与设置、可重复安装与卸载', (t) => {
  const dir = tempDir(t, 'wdd-plugin-install-');
  const configDir = path.join(dir, 'cli-config');
  fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
  const originalSettings = { theme: 'dark', enabledPlugins: { 'other@x': true, 'workdaddy@workdaddy': false } };
  const originalRegistry = { version: 2, plugins: { 'other@x': [{ scope: 'user', installPath: '/tmp/other', version: '0.1.0' }] } };
  fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify(originalSettings, null, 2));
  fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify(originalRegistry, null, 2));
  const result = installer.installPlugin({ configDir, profile: 'codebuddy-cn', node: 'C:/fake/node.exe' });
  assert.equal(result.ok, true); assert.equal(result.pluginKey, 'workdaddy@workdaddy');
  assert.ok(fs.existsSync(path.join(result.installPath, 'hooks', 'index.js')));
  const bridgeConfig = JSON.parse(fs.readFileSync(path.join(result.installPath, 'bridge-config.json'), 'utf8'));
  assert.equal(bridgeConfig.profile, 'codebuddy-cn');
  const settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  assert.equal(settings.enabledPlugins['other@x'], true); assert.equal(settings.enabledPlugins['workdaddy@workdaddy'], true);
  const registry = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.deepEqual(registry.plugins['other@x'], originalRegistry.plugins['other@x']); assert.equal(registry.plugins['workdaddy@workdaddy'].length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json.workdaddy.bak'), 'utf8')), originalSettings);
  const firstInstalledAt = registry.plugins['workdaddy@workdaddy'][0].installedAt;
  const again = installer.installPlugin({ configDir, node: 'D:/node/node.exe', noAutoCheckin: true });
  const registryAgain = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.equal(registryAgain.plugins['workdaddy@workdaddy'][0].installedAt, firstInstalledAt);
  assert.equal(JSON.parse(fs.readFileSync(path.join(again.installPath, 'bridge-config.json'), 'utf8')).node, 'D:/node/node.exe');
  assert.throws(() => installer.installPlugin({ configDir, profile: 'codebuddy-intl' }), /只支持国内版/);
  const removed = installer.uninstallPlugin({ configDir });
  assert.equal(removed.ok, true); assert.equal(removed.removedRegistry, true); assert.equal(removed.removedEnabled, true); assert.equal(removed.removedCache, true);
  assert.equal(fs.existsSync(path.join(configDir, 'plugins', 'cache', 'workdaddy')), false);
  const settingsAfter = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  const registryAfter = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  assert.equal(settingsAfter.enabledPlugins['other@x'], true);
  assert.equal(Object.prototype.hasOwnProperty.call(settingsAfter.enabledPlugins, 'workdaddy@workdaddy'), false);
  assert.deepEqual(registryAfter.plugins['other@x'], originalRegistry.plugins['other@x']);
  assert.equal(installer.uninstallPlugin({ configDir }).removedRegistry, false);
});
test('安装器：dry-run 不落盘、损坏配置与路径穿越拒绝', (t) => {
  const dir = tempDir(t, 'wdd-plugin-dry-');
  assert.equal(installer.installPlugin({ configDir: dir, dryRun: true }).dryRun, true); assert.equal(fs.existsSync(path.join(dir, 'plugins')), false);
  const broken = path.join(dir, 'broken'); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, 'settings.json'), '{not json');
  assert.throws(() => installer.installPlugin({ configDir: broken }), /不是有效 JSON/); assert.equal(fs.readFileSync(path.join(broken, 'settings.json'), 'utf8'), '{not json');
  const evil = path.join(dir, 'evil'); fs.mkdirSync(path.join(evil, '.codebuddy-plugin'), { recursive: true });
  fs.writeFileSync(path.join(evil, '.codebuddy-plugin', 'plugin.json'), JSON.stringify({ name: 'workdaddy', version: '1.0.0/../../../../escaped' }));
  assert.throws(() => installer.installPlugin({ configDir: path.join(dir, 'evil-config'), sourceDir: evil }), /版本号无效/); assert.equal(fs.existsSync(path.join(dir, 'escaped')), false);
});
test('桥接：HMAC 挑战通过后才在 ping 中发送 token', async (t) => {
  const token = 'secret-api-token'; const seen = [];
  const makeServer = (valid) => http.createServer((req, res) => {
    seen.push({ url: req.url, tokenHeader: req.headers['x-workdaddy-token'] || '' });
    res.setHeader('Content-Type', 'application/json');
    if (String(req.url).startsWith('/api/cli/challenge')) {
      const nonce = new URL(req.url, 'http://127.0.0.1').searchParams.get('nonce');
      const signature = valid ? crypto.createHmac('sha256', token).update(nonce).digest('hex') : '0'.repeat(64);
      res.end(JSON.stringify({ ok: true, cli: 1, profile: 'codebuddy-cn', nonce, signature })); return;
    }
    if (valid && req.url === '/api/cli/ping' && req.headers['x-workdaddy-token'] === token) { res.end(JSON.stringify({ ok: true, cli: 1, profile: 'codebuddy-cn' })); return; }
    res.statusCode = 401; res.end('{}');
  });
  const fakePort = await listen(makeServer(false), t);
  assert.equal(await bridge.verifyDaemonOnPort(fakePort, token, 'codebuddy-cn', 500), null);
  assert.equal(seen.some((item) => item.tokenHeader), false);
  const realPort = await listen(makeServer(true), t);
  const verified = await bridge.verifyDaemonOnPort(realPort, token, 'codebuddy-cn', 500);
  assert.ok(verified && verified.pong.ok); assert.equal(seen.find((item) => item.url === '/api/cli/ping').tokenHeader, token);
});
test('桥接：随包插件同步与远端更新只升不降，离线不报错', async (t) => {
  const dir = tempDir(t, 'wdd-plugin-sync-');
  const bridgePath = path.join(scriptsDir, 'codebuddy-cli-bridge.js');
  const configDir = path.join(dir, 'cli');
  installer.installPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe' });
  const registryFile = path.join(configDir, 'plugins', 'installed_plugins.json');
  const writeVersion = (version) => { const r = JSON.parse(fs.readFileSync(registryFile, 'utf8')); r.plugins['workdaddy@workdaddy'][0].version = version; fs.writeFileSync(registryFile, JSON.stringify(r, null, 2)); };
  const currentVersion = installer.readPluginManifest().version;
  assert.equal(bridge.syncInstalledPluginFromLocal({ configDir: path.join(dir, 'untouched'), env: {} }).reason, 'not-installed');
  writeVersion('1.0.0');
  const local = bridge.syncInstalledPluginFromLocal({ configDir, bridge: bridgePath, env: {} });
  assert.equal(local.toVersion, currentVersion); assert.equal(fs.readFileSync(path.join(local.installPath, 'hooks', 'index.js'), 'utf8'), fs.readFileSync(path.join(pluginDir, 'hooks', 'index.js'), 'utf8'));
  assert.equal(bridge.syncInstalledPluginFromLocal({ configDir, bridge: bridgePath, env: {} }).reason, 'up-to-date');
  writeVersion('1.0.0');
  const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const remotePackage = JSON.stringify({ name: 'workdaddy', version: '9.9.9', type: 'module' });
  const remoteHooksJson = JSON.stringify({ modules: ['./index.js'] });
  const remoteHooksIndex = '// remote-hook-v999\n';
  const remoteManifest = { name: 'workdaddy', version: '9.9.9', description: 'remote', files: { 'package.json': sha(remotePackage), 'hooks/hooks.json': sha(remoteHooksJson), 'hooks/index.js': sha(remoteHooksIndex) } };
  const remoteFiles = {
    'codebuddy-cli-plugin/.codebuddy-plugin/plugin.json': JSON.stringify(remoteManifest), 'codebuddy-cli-plugin/package.json': remotePackage,
    'codebuddy-cli-plugin/hooks/hooks.json': remoteHooksJson, 'codebuddy-cli-plugin/hooks/index.js': remoteHooksIndex,
  };
  let requested = [];
  const server = http.createServer((req, res) => {
    const key = String(req.url || '').replace(/^\//, ''); requested.push(key);
    if (key in remoteFiles) { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(remoteFiles[key]); return; }
    res.statusCode = 404; res.end('not found');
  });
  const port = await listen(server, t);
  const env = { WDD_RAW_BASE: 'http://127.0.0.1:' + port };
  const remote = await bridge.updateInstalledPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe', env });
  assert.equal(remote.updated, true); assert.equal(remote.source, 'remote'); assert.equal(remote.toVersion, '9.9.9');
  assert.equal(requested.some((item) => item.includes('codebuddy-cli-plugin-install.js')), false);
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const remotePath = registry.plugins['workdaddy@workdaddy'][0].installPath;
  assert.equal(registry.plugins['workdaddy@workdaddy'][0].version, '9.9.9'); assert.equal(fs.readFileSync(path.join(remotePath, 'hooks', 'index.js'), 'utf8'), remoteHooksIndex);
  requested = [];
  const upToDate = await bridge.updateInstalledPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe', env });
  assert.equal(upToDate.updated, false); assert.equal(requested.some((item) => item.includes('hooks/index.js')), false);
  const offline = await bridge.updateInstalledPlugin({ configDir, bridge: bridgePath, node: 'C:/node.exe', env: {}, bases: ['http://127.0.0.1:1'], remoteTimeoutMs: 300 });
  assert.equal(offline.ok, true); assert.equal(offline.updated, false); assert.match(offline.remoteError, /127\.0\.0\.1:1/);
});
test('插件 hooks：注册 5 条命令、每日检查更新并持久化状态', async () => {
  const { pathToFileURL } = require('node:url');
  const mod = await import(pathToFileURL(path.join(pluginDir, 'hooks', 'index.js')).href + '?hooks-test=' + Date.now());
  const handlers = {};
  const on = (name, filter, fn) => { handlers[typeof filter === 'object' && filter && filter.command ? name + ':' + filter.command : name] = typeof filter === 'function' ? filter : fn; };
  mod.register(on);
  const makeEnv = (registerImpl, sharedStore, envValues = {}) => {
    const registered = []; const logs = []; const toasts = []; const runs = []; const timers = [];
    const store = sharedStore || new Map();
    const $ = {
      plugin: { root: pluginDir },
      command: { register: async (spec) => { if (registerImpl) return registerImpl(spec); registered.push(spec); } },
      clock: { now: async () => Date.now(), after: (ms, fn) => { timers.push({ ms, fn }); } },
      store: { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } },
      ui: { toast: (text) => { toasts.push(String(text)); }, status: () => {}, log: async (text) => { logs.push(String(text)); } },
      fs: { read: async (file) => fs.readFileSync(file, 'utf8'), exists: async (file) => fs.existsSync(file) },
      env: { get: async (name) => envValues[name] },
      process: { run: async (argv, opts) => { runs.push({ argv: argv.slice(), opts }); return { stdout: JSON.stringify({ ok: true, updated: true, toVersion: '1.3.5', version: '1.3.5' }), stderr: '', exitCode: 0 }; } },
    };
    return { $, registered, logs, toasts, runs, timers, store };
  };
  const waitFor = async (predicate) => { for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const env = makeEnv();
  const next = { cwd: 'E:/WorkDaddy' };
  assert.equal(await handlers['session.start'](env.$, {}, async () => next), next);
  assert.deepEqual(env.registered.map((spec) => spec.name), ['check', 'switch', 'limits', 'history', 'wdd']);
  for (const spec of env.registered) assert.ok(spec.description.startsWith('WorkDaddy：'), spec.name);
  assert.equal(env.registered.find((spec) => spec.name === 'check').argumentHint, '[账号]');
  assert.equal(env.store.get('commandRegistration').failed.length, 0);
  for (const [command, args] of [['check', '--data-dir=/tmp/x'], ['switch', '--auth-target=/tmp/x'], ['history', '--data-dir=/tmp/x']]) {
    assert.match((await handlers['command.run:' + command](env.$, { args })).text, /命令参数不能以 - 开头/);
  }
  const updateTimer = env.timers.find((timer) => timer.ms === 6000);
  assert.ok(updateTimer); updateTimer.fn();
  await waitFor(() => env.runs.length > 0 && env.toasts.length > 0);
  assert.equal(env.runs[0].argv[env.runs[0].argv.length - 1], 'update');
  assert.equal(env.store.get('pluginUpdate').version, '1.3.5'); assert.match(env.toasts[0], /1\.3\.5/); assert.match(env.toasts[0], /重启/);
  const second = makeEnv(null, env.store);
  await handlers['session.start'](second.$, {}, async () => ({}));
  second.timers.find((timer) => timer.ms === 6000).fn();
  await new Promise((resolve) => setTimeout(resolve, 30)); assert.equal(second.runs.length, 0);
  const failedEnv = makeEnv(async (spec) => { if (spec.name === 'wdd') throw new Error('/wdd is a built-in command'); });
  await handlers['session.start'](failedEnv.$, {}, async () => ({}));
  assert.deepEqual(failedEnv.store.get('commandRegistration').failed, [{ name: 'wdd', error: '/wdd is a built-in command' }]);
  assert.ok(failedEnv.logs.some((line) => line.includes('WorkDaddy 命令注册失败')));
});
test('桥接：账号表格、历史报告、签到状态与参数解析', () => {
  const resetAt = Date.now() + 3600000;
  const accounts = [
    sampleAccount({ todayUsage: { date: '2026-12-21', used: 1.25, count: 3, synced: true } }),
    sampleAccount({ uid: 'u2', nickname: '小红', note: '工作号', phone: '13900000002', credits: 6.5, creditsStale: true, todayUsage: { used: 0, count: 0, synced: true }, modelRateLimits: [{ modelId: 'glm-4.7', modelName: 'GLM 4.7', resetAt, reasonCode: 6004 }] }),
    sampleAccount({ uid: 'u3', nickname: '测试 | 号', phone: '', credits: null, authRejected: true }),
    sampleAccount({ uid: 'u4', nickname: '过期限流', phone: '', modelRateLimits: [{ modelId: 'old', resetAt: Date.now() - 60000 }] }),
  ];
  assert.equal(bridge.creditsCell(accounts[0]).text, '15.75'); assert.equal(bridge.creditsCell(accounts[1], { staleMark: true }).text, '≈6.50');
  assert.equal(bridge.creditsCell(accounts[2]).text, '-'); assert.equal(bridge.rateLimitCell(accounts[1]).text, '1 个模型');
  assert.equal(bridge.rateLimitCell(accounts[3]).text, '正常'); assert.equal(bridge.todayUsageCell(accounts[0]).text, '1.25');
  assert.equal(bridge.todayUsageCell(accounts[2]).text, '-');
  const table = bridge.renderMarkdownAccountTable(accounts, 'u1', {
    checkinResolver: (a) => (a.uid === 'u1' ? { text: '签到成功', style: 'good' } : a.uid === 'u2' ? { text: '已签到', style: 'good' } : { text: '登录过期', style: 'bad' }),
    staleMark: false,
  });
  const lines = table.split('\n');
  assert.equal(lines[0], '| # | 账号 | 手机号 | 签到 | ✦ 积分 | 今日消耗 | 限流 |');
  assert.equal(lines[2], '| 1 | 小明（当前） | 13800000001 | 签到成功 | 15.75 | 1.25 | 正常 |');
  assert.equal(lines[4], '| 3 | 测试 \\| 号 | - | 登录过期 | - | - | - |');
  assert.equal((table.match(/✦/g) || []).length, 1);
  assert.deepEqual(['2', '13900000002', '工作号', 'u1'].map((q) => bridge.resolveAccountQuery(accounts, q)[0].uid), ['u2', 'u2', 'u2', 'u1']);
  assert.deepEqual(bridge.totalsParts([sampleAccount({ credits: 10, todayUsage: { used: 2.5, count: 4, synced: true } }), sampleAccount({ uid: 'u2', credits: 30, todayUsage: { used: 0.5, count: 1, synced: true } }), sampleAccount({ uid: 'u4', credits: 99, creditUnlimited: true })]),
    ['✦ 剩余积分 40.00 +1 个不限量', '今日消耗 3.00']);
  assert.equal(bridge.formatDuration(45 * 1000), '1 分钟'); assert.equal(bridge.formatDuration(2 * 86400000 + 3 * 3600000), '2 天 3 小时');
  assert.throws(() => bridge.parseHistoryDays('14'), /天数只支持 7 \/ 30 \/ 90/);
  const history = bridge.buildHistoryReport({
    from: '2026-12-15', to: '2026-12-21', accounts: [{ uid: 'u1', nickname: '小明' }, { uid: 'u2', nickname: '小红 | 工作' }],
    daily: [{ uid: 'u1', date: '2026-12-21', used: 1.25, count: 3 }, { uid: 'u2', date: '2026-12-21', used: 0.5, count: 2 }, { uid: 'u1', date: '2026-12-20', used: 2, count: 4 }],
    failures: [{ uid: 'u3', nickname: '过期号', error: '登录身份过期或不可用 请重新登录后重试' }],
  }, { days: 7 });
  assert.equal(history.totalUsed, 3.75); assert.equal(history.totalCalls, 9);
  assert.deepEqual(history.accounts.map((item) => [item.uid, item.used, item.count]), [['u1', 3.25, 7], ['u2', 0.5, 2]]);
  assert.match(history.text, /## WorkDaddy 积分消耗/); assert.match(history.text, /\| 3\.75 \| 0\.54 \| 9 \| 12-20 · 2\.00 \|/);
  assert.match(history.text, /> 查询失败 · \*\*过期号\*\*/);
  assert.match(bridge.renderBarChart({ rows: [{ label: '小明', value: 3, valueText: '3.00', share: '75.0%', suffix: '3 次' }], max: 3, barWidth: 8 }), /小明\s+3\.00\s+█{8}\s+75\.0%\s+3 次/);
  assert.equal(bridge.checkinResultStatus({ ok: true }).text, '签到成功'); assert.equal(bridge.checkinResultStatus({ reason: 'auth-expired', code: 401 }).text, '登录过期');
  assert.deepEqual(bridge.checkinSummary([{ uid: 'u1', ok: true }, { uid: 'u2', ok: true, already: true }, { uid: 'u3', skipped: true, date: '2026-12-21' }, { uid: 'u4', ok: false, reason: 'auth-expired', code: 401 }, { uid: 'u5', ok: false, inactive: true }, { uid: 'u6', ok: false, message: 'boom' }]),
    { total: 6, success: 1, already: 2, failed: 2, expired: 1, inactive: 1 });
  assert.equal(bridge.CLI_PROFILE, 'codebuddy-cn'); assert.throws(() => bridge.parseArgs(['check', '--profile', 'codebuddy-intl']), /未知参数/);
  const parsed = bridge.parseArgs(['check', '13800000001', '--data-dir', 'E:/d', '--auto']);
  assert.equal(parsed.command, 'check'); assert.deepEqual(parsed.rest, ['13800000001']); assert.equal(parsed.options.dataDir, 'E:/d');
  assert.deepEqual(bridge.BRIDGE_COMMANDS, ['check', 'list', 'switch', 'limits', 'history', 'update']); assert.throws(() => bridge.parseArgs(['check', '--unknown']), /未知参数/);
});
test('桥接：解析并同步官方 CLI 登录文件，切号保留 daemon 对齐格式', async (t) => {
  const dir = tempDir(t, 'wdd-cli-auth-');
  const authFile = 'Tencent-Cloud.coding-copilot.info';
  assert.equal(bridge.resolveCliAuthFile({ env: { CODEBUDDY_AUTH_FILE_PATH: '"E:/quoted/cli.info"' }, platform: 'win32' }), path.resolve('E:/quoted/cli.info'));
  const source = path.join(dir, 'workdaddy', 'native-current.info'); const target = path.join(dir, 'cli', authFile);
  fs.mkdirSync(path.dirname(source), { recursive: true }); fs.mkdirSync(path.dirname(target), { recursive: true });
  const session = { account: { uid: 'u2', nickname: '小红' }, auth: { accessToken: 'a2', refreshToken: 'r2', expiresAt: Date.now() + 3600000 } };
  fs.writeFileSync(source, JSON.stringify(session)); fs.writeFileSync(target, JSON.stringify({ account: { uid: 'old' }, auth: { refreshToken: 'old' } }));
  fs.writeFileSync(target + '.logged-out', '');
  const synced = bridge.syncCliAuthFile({ source, target });
  assert.equal(synced.synced, true); assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8')); assert.equal(fs.existsSync(target + '.logged-out'), false);
  assert.equal(bridge.syncCliAuthFile({ source, target: source }).reason, 'same-file');
  assert.match(bridge.syncCliAuthFile({ source: path.join(dir, 'missing.info'), target }).error, /读取登录文件失败/);
  const wddAuth = path.join(dir, 'data', 'native-current.info'); const cliTarget = path.join(dir, 'ext', authFile);
  fs.mkdirSync(path.dirname(wddAuth), { recursive: true }); fs.mkdirSync(path.dirname(cliTarget), { recursive: true });
  const fresh = { account: { uid: 'u1', nickname: '小红' }, auth: { accessToken: 'a-fresh', refreshToken: 'r-fresh', domain: 'www.codebuddy.cn', lastRefreshTime: 2000, expiresAt: 9999999999999 } };
  fs.writeFileSync(wddAuth, JSON.stringify(fresh));
  fs.writeFileSync(cliTarget, JSON.stringify({ account: { uid: 'u2' }, auth: { accessToken: 'a-old', refreshToken: 'r-old' } }));
  fs.writeFileSync(cliTarget + '.logged-out', '');
  let switchResponse = null; let lastSwitchBody = null;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/accounts') { res.end(JSON.stringify({ ok: true, current: { uid: 'u1' }, accounts: [{ uid: 'u1', nickname: '小红' }, { uid: 'u2', nickname: '小蓝' }] })); return; }
    if (req.method === 'POST' && req.url === '/api/cli/switch') {
      let chunk = ''; req.on('data', (c) => { chunk += c; });
      req.on('end', () => {
        try { lastSwitchBody = JSON.parse(chunk || '{}'); } catch (_) { lastSwitchBody = null; }
        if (switchResponse) { res.end(JSON.stringify(switchResponse)); return; }
        if (lastSwitchBody && lastSwitchBody.uid === 'u1') {
          const body = JSON.parse(fs.readFileSync(wddAuth, 'utf8'));
          const aligned = { account: body.account, auth: body.auth, id: 'Tencent-Cloud.genie-ide-cn', converted: true, token: body.auth.accessToken, accessToken: body.account.uid + '+' + body.auth.accessToken, refreshToken: body.auth.refreshToken, expiresAt: body.auth.expiresAt, domain: body.auth.domain };
          fs.writeFileSync(cliTarget, JSON.stringify(aligned)); try { fs.unlinkSync(cliTarget + '.logged-out'); } catch (_) {}
          res.end(JSON.stringify({ ok: true, uid: 'u1', nickname: '小红', unchanged: true, cliAuthSynced: true, cliAuthFile: cliTarget })); return;
        }
        res.end(JSON.stringify({ ok: false, error: 'unexpected' }));
      }); return;
    }
    res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  const port = await listen(server, t);
  const ctx = { port, token: 'test-token', dataDir: dir, ping: { authFile: wddAuth }, cliAuthTarget: cliTarget };
  const same = await bridge.runSwitch(ctx, { uid: 'u1' });
  assert.deepEqual(lastSwitchBody, { uid: 'u1' }); assert.equal(same.unchanged, true); assert.equal(same.cliAuthSynced, true);
  const afterSame = JSON.parse(fs.readFileSync(cliTarget, 'utf8'));
  assert.equal(afterSame.account.uid, 'u1'); assert.equal(afterSame.id, 'Tencent-Cloud.genie-ide-cn'); assert.equal(afterSame.accessToken, 'u1+a-fresh');
  assert.equal(fs.existsSync(cliTarget + '.logged-out'), false);
  switchResponse = { ok: true, uid: 'u2', nickname: '小蓝', cliAuthSynced: true, cliAuthFile: cliTarget };
  fs.writeFileSync(cliTarget, JSON.stringify({ account: { uid: 'u2' }, auth: { accessToken: 'a-u2', refreshToken: 'r-u2' }, id: 'Tencent-Cloud.genie-ide-cn', converted: true }));
  assert.equal((await bridge.runSwitch(ctx, { uid: 'u2' })).uid, 'u2'); assert.equal(JSON.parse(fs.readFileSync(cliTarget, 'utf8')).id, 'Tencent-Cloud.genie-ide-cn');
});
test('打包与接线：三平台携带插件目录，daemon 提供 CLI 端点', () => {
  const runtime = new Set(profiles.BUILD_RUNTIME_FILES);
  for (const file of ['codebuddy-cli-bridge.js', 'codebuddy-cli-plugin-install.js', 'daemon.js']) assert.equal(runtime.has(file), true, file);
  assert.equal(runtime.has('workdaddy-cli.js'), false);
  for (const platform of ['windows', 'macos', 'linux']) assert.equal(profiles.validateBuildInputs(rootDir, platform), true);
  const win = fs.readFileSync(path.join(rootDir, 'tools', 'build', 'build-win-zip.sh'), 'utf8');
  assert.match(win, /codebuddy-cli-bridge\.js/); assert.doesNotMatch(win, /WorkDaddy-CLI\.cmd|workdaddy-cli\.js/);
  assert.match(fs.readFileSync(path.join(rootDir, 'tools', 'build', 'build-mac-dmg.sh'), 'utf8'), /cp -R scripts\/codebuddy-cli-plugin/);
  assert.match(fs.readFileSync(path.join(rootDir, 'tools', 'build', 'build-linux-deb.sh'), 'utf8'), /cp -R scripts\/codebuddy-cli-plugin/);
  const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8');
  for (const pattern of [/\/api\/cli\/ping/, /\/api\/cli\/switch/, /authFile: AUTH_FILE/]) assert.match(daemonSource, pattern);
  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  for (const phrase of ['codebuddy-cli-plugin-install.js', '/check', '/switch', 'WDD_AUTO_UPDATE']) assert.ok(readme.includes(phrase), phrase);
  assert.equal(fs.existsSync(path.join(rootDir, 'WorkDaddy-CLI.cmd')), false);
  const cmdSource = fs.readFileSync(path.join(rootDir, 'Install-CodeBuddy-Plugin.cmd'), 'utf8');
  assert.doesNotMatch(cmdSource, /[^\x00-\x7F]/);
});
