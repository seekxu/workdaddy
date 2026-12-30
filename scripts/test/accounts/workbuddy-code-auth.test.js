'use strict';

// WorkBuddy Code 升级适配守卫：产品名与包名唯一来源、workbuddy.cn 认证/业务域、
// 刷新请求头与超时、新版 IDE UA 解析、扩展共享登录文件兜底。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { PROFILES, PACKAGE_NAMES, BUILD_PRODUCTS, isCodeBuddyBinary, officialClientBinaryNames } = require('../../profiles.js');
const { refreshAuthToken } = require('../../token-refresh.js');
const { normalizeAuthDomain, tokenIssuerOrigin } = require('../../lib.js');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function runDaemonSlice(startMarker, endMarker, sandbox, expose) {
  const start = daemonSource.indexOf(startMarker);
  const end = daemonSource.indexOf(endMarker, start > 0 ? start + startMarker.length : 0);
  assert.ok(start > 0 && end > start, `找不到源码段: ${startMarker}`);
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + `\n${expose}`, sandbox);
  return sandbox;
}

test('官方更名后兼容新旧客户端名与目录，我们的产品包名保持不变', () => {
  assert.equal(PROFILES['codebuddy-cn'].name, 'WorkBuddy Code CN');
  assert.equal(PROFILES['codebuddy-intl'].name, 'WorkBuddy Code');
  assert.equal(PROFILES['codebuddy-cn'].appName, 'CodeDaddy CN');
  assert.equal(PROFILES['codebuddy-intl'].appName, 'CodeDaddy');
  assert.deepEqual(PACKAGE_NAMES, {
    'workbuddy-cn': 'workdaddy-cn',
    'workbuddy-ai': 'workdaddy-ai',
    'codebuddy-cn': 'codedaddy-cn',
    'codebuddy-intl': 'codedaddy-ai',
  });
  assert.deepEqual(PROFILES['codebuddy-cn'].binaryNames, ['WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe']);
  assert.deepEqual(PROFILES['codebuddy-intl'].binaryNames, ['WorkBuddy Code.exe', 'CodeBuddy.exe']);
  assert.deepEqual(officialClientBinaryNames('codebuddy-cn'), ['WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe']);
  assert.deepEqual(officialClientBinaryNames('codebuddy-intl'), ['WorkBuddy Code.exe', 'CodeBuddy.exe']);
  assert.match(PROFILES['codebuddy-cn'].appPath, /WorkBuddy Code CN|CodeBuddy CN/);
  assert.match(PROFILES['codebuddy-intl'].appPath, /WorkBuddy Code|CodeBuddy/);
  assert.ok(BUILD_PRODUCTS['codebuddy-cn']);
  assert.ok(PROFILES['codebuddy-cn'].targetHints.includes('workbuddy code cn'));
  assert.ok(PROFILES['codebuddy-intl'].targetHints.includes('workbuddy code'));
});

test('CodeBuddy 身份校验同时接受新旧主程序名，并仍按 product.json 区分端', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-client-name-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const makeClient = (name, applicationName) => {
    const dir = path.join(tmp, `${applicationName}-${name}`);
    fs.mkdirSync(path.join(dir, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'app', 'product.json'), JSON.stringify({ applicationName }));
    const binary = path.join(dir, name);
    fs.writeFileSync(binary, '');
    return binary;
  };
  const cnNew = makeClient('WorkBuddy Code CN.exe', 'buddycn');
  const cnOld = makeClient('CodeBuddy CN.exe', 'buddycn');
  const cnLegacy = makeClient('CodeBuddy.exe', 'buddycn');
  const intlNew = makeClient('WorkBuddy Code.exe', 'buddy');
  const intlOld = makeClient('CodeBuddy.exe', 'buddy');
  const fakeNew = makeClient('WorkBuddy Code CN.exe', 'buddy');
  for (const binary of [cnNew, cnOld, cnLegacy]) {
    assert.equal(isCodeBuddyBinary(binary, 'codebuddy-cn'), true, binary);
    assert.equal(isCodeBuddyBinary(binary, 'codebuddy-intl'), false, binary);
  }
  for (const binary of [intlNew, intlOld]) {
    assert.equal(isCodeBuddyBinary(binary, 'codebuddy-intl'), true, binary);
    assert.equal(isCodeBuddyBinary(binary, 'codebuddy-cn'), false, binary);
  }
  assert.equal(isCodeBuddyBinary(fakeNew, 'codebuddy-cn'), false, 'product.json 不匹配不能仅凭文件名放行');
});

test('Windows 安装器扫描新旧官方客户端名与目录，不改变产品包名', () => {
  const iss = fs.readFileSync(path.join(scriptsDir, 'win', 'workdaddy.iss'), 'utf8');
  for (const name of ['WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe', 'WorkBuddy Code.exe']) {
    assert.ok(iss.includes(name), '安装器缺少客户端名 ' + name);
  }
  for (const dir of [
    'Programs\\WorkBuddy Code CN',
    'Programs\\WorkBuddy Code',
    'Programs\\CodeBuddy CN',
    'Programs\\CodeBuddy',
  ]) assert.ok(iss.includes(dir), '安装器缺少扫描目录 ' + dir);
  assert.match(iss, /CodeDaddy/);
  assert.match(iss, /CodeDaddy-CN/);
  assert.match(iss, /CodeDaddy-AI/);
});

test('WorkDaddy 国内版业务、无感登录与换发统一走 workbuddy.cn 域', () => {
  const cn = PROFILES['workbuddy-cn'];
  assert.equal(cn.apiHost, 'https://www.workbuddy.cn');
  assert.equal(cn.authApiHost, 'https://www.workbuddy.cn');
  assert.equal(cn.tokenRefreshApiHost, 'https://www.workbuddy.cn');
  assert.ok(cn.hostAuthHosts.includes('www.codebuddy.cn'), '旧 codebuddy.cn 遗留登录文件仍要能解析');
  assert.equal(PROFILES['workbuddy-ai'].apiHost, 'https://www.workbuddy.ai');
  assert.equal(PROFILES['workbuddy-ai'].tokenRefreshApiHost, undefined);
  assert.equal(PROFILES['codebuddy-cn'].apiHost, 'https://www.codebuddy.cn');
  assert.ok(daemonSource.indexOf('const WB_API_ENDPOINT = PROFILE.authApiHost || PROFILE.apiHost') > 0);
  assert.match(daemonSource, /refreshAuthToken\(auth, \{\s*apiHost: PROFILE\.tokenRefreshApiHost \|\| PROFILE\.apiHost/);
});

test('apiHostForToken 按 token 签发域选 host，兼容旧 codebuddy.cn 链', () => {
  const sandbox = runDaemonSlice('const API_HOST_ROOT_DOMAINS =', 'function isCodeBuddyProfile()', {
    PROFILE: { id: 'workbuddy-cn', region: 'cn', apiHost: 'https://www.workbuddy.cn' },
    normalizeAuthDomain, tokenIssuerOrigin, URL, String,
  }, 'this.apiHostForToken = apiHostForToken;');
  const jwt = (iss) => `header.${Buffer.from(JSON.stringify({ iss })).toString('base64url')}.sig`;
  assert.equal(sandbox.apiHostForToken(jwt('https://www.workbuddy.cn/auth/realms/copilot'), 'https://www.workbuddy.cn'),
    'https://www.workbuddy.cn');
  assert.equal(sandbox.apiHostForToken(jwt('https://www.codebuddy.cn/auth/realms/copilot'), 'https://www.workbuddy.cn'),
    'https://www.codebuddy.cn', '旧链按实际签发域请求，不跨域 401');
  assert.equal(sandbox.apiHostForToken(jwt('https://copilot.tencent.com/auth/realms/copilot'), 'https://www.workbuddy.cn'),
    'https://www.workbuddy.cn');
  assert.equal(sandbox.apiHostForToken('opaque-token', 'https://www.workbuddy.cn'), 'https://www.workbuddy.cn');
  sandbox.PROFILE = { id: 'workbuddy-ai', region: 'intl', apiHost: 'https://www.workbuddy.ai' };
  assert.equal(sandbox.apiHostForToken(jwt('https://www.workbuddy.ai/auth/realms/copilot'), 'https://www.workbuddy.ai'),
    'https://www.workbuddy.ai');
});

test('liveSessionPath 跟随 5.13 迁移后的动态登录位，其它产品保持原路径', () => {
  const oldFile = path.join('C:', 'legacy', 'auth', 'workbuddy-desktop.info');
  const newFile = path.join('C:', 'data', '.workbuddy', 'auth', 'workbuddy-desktop.info');
  const sandbox = runDaemonSlice('function liveSessionPath(profile) {', 'function readSessionFile(file) {', {
    PROFILE: { id: 'workbuddy-cn', kind: 'workbuddy', authFile: oldFile },
    PROFILES: { 'workbuddy-cn': { authFile: oldFile } },
    resolveAuthFileNow: () => newFile,
  }, 'this.liveSessionPath = liveSessionPath;');
  assert.equal(sandbox.liveSessionPath({ id: 'workbuddy-cn', kind: 'workbuddy', authFile: oldFile }), newFile);
  assert.equal(sandbox.liveSessionPath({ id: 'codebuddy-cn', kind: 'codebuddy', authFile: path.join('C:', 'cd', 'native-current.info') }),
    path.join('C:', 'cd', 'native-current.info'));
});

test('新版刷新请求带来源与域标识，挂起请求按超时中止', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { accessToken: 'access-new', refreshToken: 'refresh-new', expiresAt: Date.now() + 86400000 } }),
    };
  };
  const result = await refreshAuthToken({
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    domain: 'www.codebuddy.cn',
  }, { apiHost: 'https://www.codebuddy.cn', fetchImpl, userAgent: 'WorkDaddy/5.2.0.14', now: 1_800_000_000_000 });
  assert.equal(result.ok, true);
  assert.equal(result.auth.accessToken, 'access-new');
  assert.match(calls[0].url, /\/v2\/plugin\/auth\/token\/refresh$/);
  assert.equal(calls[0].options.headers['X-Refresh-Token'], 'refresh-old');
  assert.equal(calls[0].options.headers.authorization, 'Bearer access-old');
  assert.equal(calls[0].options.headers['X-Auth-Refresh-Source'], 'plugin');
  assert.equal(calls[0].options.headers['X-Domain'], 'www.codebuddy.cn');
  assert.equal(calls[0].options.headers['user-agent'], 'WorkDaddy/5.2.0.14');

  const fallback = await refreshAuthToken({ accessToken: 'a', refreshToken: 'r' }, {
    apiHost: 'https://www.codebuddy.ai/', fetchImpl, refreshSource: 'ide-main',
  });
  assert.equal(fallback.ok, true);
  assert.equal(calls[1].options.headers['X-Auth-Refresh-Source'], 'ide-main');
  assert.equal(calls[1].options.headers['X-Domain'], 'www.codebuddy.ai');

  const hang = await refreshAuthToken({ accessToken: 'a', refreshToken: 'r' }, {
    apiHost: 'https://www.workbuddy.cn',
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
    timeoutMs: 30,
  });
  assert.equal(hang.ok, false);
  assert.equal(hang.error, '刷新请求超时');
});

test('新版 IDE UA 仍能解析客户端版本', () => {
  const start = injectSource.indexOf('  function wbsClientVersion(userAgent) {');
  const end = injectSource.indexOf('  var WBS_LANGUAGE =', start);
  assert.ok(start > 0 && end > start, '找不到 wbsClientVersion');
  const sandbox = { CAPS: { clientName: 'WorkBuddy Code CN' }, WBS_PROFILE_IS_AI: false, String };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.version = wbsClientVersion;', sandbox);
  assert.equal(sandbox.version('Mozilla/5.0 (Windows NT 10.0) CodeBuddyCN/1.122.1 Electron/37 codebuddy/5.1.0 WorkBuddy/5.1.0'), '1.122.1');
  assert.equal(sandbox.version('Mozilla/5.0 CodeBuddy CN/1.2.23 Chrome/130'), '1.2.23');
  assert.equal(sandbox.version('Mozilla/5.0 WorkBuddy AI/1.5.0'), '1.5.0');
  assert.equal(sandbox.version('Mozilla/5.0 WorkBuddy/1.2.23'), '1.2.23');
  assert.equal(sandbox.version('Mozilla/5.0 Chrome/151.0.0.0'), '');
});

test('新版扩展共享登录文件按区域域名兜底读取', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = (uid, domain) => JSON.stringify({ account: { uid }, auth: { accessToken: 'tok', refreshToken: 'ref', domain } });
  fs.writeFileSync(path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info'), session('uid-live', 'www.codebuddy.cn'));
  fs.writeFileSync(path.join(root, 'Tencent-Cloud.genie-ide-intl@codebuddyai.info'), session('uid-other', 'www.codebuddy.ai'));
  const sandbox = runDaemonSlice('function readCodeBuddyOfficialSharedAuth(', '/* [cli-offline-switch] begin', {
    fs, path, URL,
    plat: { extensionAuth: root },
    PROFILE: { apiHost: 'https://www.codebuddy.cn' },
    codeBuddyNative: {},
    parseAuthJson: (value) => !!(value && value.account && value.auth && value.auth.accessToken),
    accountIdentity: (account) => String((account && account.uid) || ''),
    wdCompatAuthToken: (auth) => String((auth && (auth.accessToken || auth.access_token)) || ''),
  }, 'this.readOfficial = readCodeBuddyOfficialSharedSession; this.readSharedAuth = readCodeBuddyOfficialSharedAuth;');
  assert.equal(sandbox.readOfficial().account.uid, 'uid-live');
  const detailed = sandbox.readSharedAuth();
  assert.equal(detailed.session.account.uid, 'uid-live');
  assert.equal(detailed.content, fs.readFileSync(detailed.file, 'utf8'));
  assert.match(daemonSource, /session = readCodeBuddyOfficialSharedSession\(\)/);
});
