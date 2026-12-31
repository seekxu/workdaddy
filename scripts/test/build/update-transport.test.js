'use strict';

// 更新传输与下载兜底行为锁：按主机证书链回退、PowerShell 302/状态码/续传处理、哈希入环换源与手动下载入口。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test'), vm = require('node:vm');
const S = require('../../update-service.js');

const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const inject = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const slice = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界必须存在: ' + start);
  return src.slice(i, j);
};
const hostFnsSrc = slice(daemon, 'function isCertificateError', 'function httpsGetPowerShell');
const assetFallbackSrc = slice(daemon, 'async function downloadAssetWithFallback', 'function formatMegabytes');
const psDownloadSrc = slice(daemon, 'function downloadUrlToFilePowerShell', 'async function downloadAssetWithFallback');
const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const certError = () => Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-transport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function transportSandbox(overrides = {}) {
  const sandbox = Object.assign({
    fs, path, URL, setTimeout, clearTimeout, IS_WIN: true, updatePowerShellHosts: new Set(), UPDATE_REQ_TIMEOUT: 10000, DAEMON_VERSION: 'test',
    UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024, log: () => {}, validateAssetUrl: S.validateAssetUrl,
    buildPowerShellDownloadScript: S.buildPowerShellDownloadScript,
    interpretPowerShellDownloadResult: S.interpretPowerShellDownloadResult,
    buildPowerShellGetScript: S.buildPowerShellGetScript,
    parsePowerShellGetOutput: S.parsePowerShellGetOutput,
  }, overrides);
  const psMock = overrides.downloadUrlToFilePowerShell;
  vm.createContext(sandbox);
  vm.runInContext(hostFnsSrc + '\n' + assetFallbackSrc + '\n' + psDownloadSrc + '\n' +
    'this.api = { downloadAssetWithFallback, downloadUrlToFilePowerShell, rememberPowerShellHost };', sandbox);
  if (typeof psMock === 'function') sandbox.downloadUrlToFilePowerShell = psMock;
  return sandbox;
}

test('某源 Node 证书失败只切该主机的下载通道，其它直连正常的源仍走 Node', async () => {
  const nodeCalls = [], psCalls = [];
  const sb = transportSandbox({
    downloadUrlToFile: async (url) => {
      nodeCalls.push(url);
      if (url.includes('github.com')) throw certError();
      return { size: 100, totalBytes: 100, resumed: false };
    },
    downloadUrlToFilePowerShell: async (url) => { psCalls.push(url); return { size: 200, totalBytes: 200, resumed: false }; },
  });
  const { downloadAssetWithFallback } = sb.api;
  // GitHub 下载先撞 Node 证书错误 → 回退 PowerShell；CNB 不受影响继续走 Node。
  assert.equal((await downloadAssetWithFallback('https://github.com/o/r/releases/download/v1/a.exe', '/tmp/a')).size, 200);
  assert.equal((await downloadAssetWithFallback('https://cnb.cool/o/r/releases/download/v1/a.exe', '/tmp/b')).size, 100);
  assert.deepEqual(psCalls, ['https://github.com/o/r/releases/download/v1/a.exe']);
  // 已学习 github.com 证书链失败：后续 github 下载直接走系统证书链，跳转目标主机证书失败也会精确记录。
  await downloadAssetWithFallback('https://github.com/o/r/releases/download/v1/b.exe', '/tmp/c');
  assert.equal(nodeCalls.filter((u) => u.includes('github.com')).length, 1);

  const redirectErr = Object.assign(certError(), { updateHost: 'objects.githubusercontent.com' });
  const sb2 = transportSandbox({
    downloadUrlToFile: async () => { throw redirectErr; },
    downloadUrlToFilePowerShell: async () => ({ size: 10, totalBytes: 10, resumed: false }),
  });
  await sb2.api.downloadAssetWithFallback('https://github.com/o/r/releases/download/v1/c.exe', '/tmp/c');
  assert.ok(sb2.updatePowerShellHosts.has('objects.githubusercontent.com'));
  assert.ok(sb2.updatePowerShellHosts.has('github.com'), '初始主机也须记忆，避免下次先撞一次失败的 Node TLS');

  // 非证书错误（如 404）绝不切换 PowerShell，也不污染主机记忆。
  const httpFailSb = transportSandbox({
    downloadUrlToFile: async () => { throw new Error('下载失败 HTTP 404'); },
    downloadUrlToFilePowerShell: async () => { throw new Error('不应调用 PowerShell'); },
  });
  await assert.rejects(httpFailSb.api.downloadAssetWithFallback('https://cnb.cool/a.exe', '/tmp/d'), /HTTP 404/);
  assert.equal(httpFailSb.updatePowerShellHosts.size, 0);
});

test('PowerShell 下载包装层拒绝半截续传成功假象，按退出码决定删卷或保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-ps-wrap-'));
  try {
    const runCase = async ({ exitCode, writeBody, stdout = '' }) => {
      const dest = path.join(dir, 'asset-' + exitCode + '-' + Math.random() + '.part');
      const fakeSpawn = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        process.nextTick(() => {
          if (writeBody != null) fs.writeFileSync(dest, writeBody);
          if (stdout) child.stdout.emit('data', Buffer.from(stdout));
          child.emit('close', exitCode);
        });
        return child;
      };
      const sb = transportSandbox({ spawn: fakeSpawn });
      const settled = await sb.api.downloadUrlToFilePowerShell('https://cnb.cool/a.exe', dest, { maxBytes: 1000 })
        .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
      return { dest, settled, kept: fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null };
    };
    const partial = await runCase({ exitCode: 4, writeBody: 'PARTIAL-BYTES' });
    assert.equal(partial.settled.ok, false, 'code=4 中途断流不能按下载成功 resolve');
    assert.equal(partial.kept, 'PARTIAL-BYTES', '可续传字节必须保留');
    assert.equal((await runCase({ exitCode: 7, writeBody: 'BAD' })).kept, null, '206 起点不符必须删残卷');
    assert.equal((await runCase({ exitCode: 8, writeBody: '' })).kept, null, '空文件必须删残卷');
    const evil = await runCase({
      exitCode: 0, writeBody: 'PAYLOAD',
      stdout: '__FINALURL__https://evil.example.com/a.exe\n__RESULT__0|7|7\n',
    });
    assert.equal(evil.kept, null, '最终地址不在白名单必须删除文件');
    assert.equal(evil.settled.error.fatal, true, '白名单安全拒绝不应继续换源重试');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PowerShell 下载子进程停滞被 JS 看门狗掐断，保留 .part 并终止子进程', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-ps-stall-'));
  try {
    const dest = path.join(dir, 'stall.exe.part');
    fs.writeFileSync(dest, 'ALREADY-DOWNLOADED');
    let killed = false;
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.kill = () => { killed = true; };
      return child; // 永不 close 也不写新字节：模拟滴流卡死/子进程挂起
    };
    const sb = transportSandbox({ spawn: fakeSpawn });
    const startedAt = Date.now();
    await assert.rejects(
      sb.api.downloadUrlToFilePowerShell('https://cnb.cool/a.exe', dest, { resume: true, stallTimeoutMs: 600 }),
      /下载停滞超过/
    );
    assert.equal(killed, true, '停滞超时必须杀掉 PowerShell 子进程');
    assert.ok(Date.now() - startedAt < 5000, '看门狗应在合理时间内触发而非干等');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'ALREADY-DOWNLOADED', '停滞超时须保留残卷供续传');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('手动下载发布页地址校验与回退：只认官方 /releases 路径，默认给国内可达的 CNB', () => {
  const fnSrc = slice(daemon, 'function releasePageUrlOf', 'function httpsGetPowerShell');
  const sb = { URL, UPDATE_REPO: 'seekxu/workdaddy', UPDATE_CNB_REPO: 'iseekxu/workdaddy' };
  vm.createContext(sb);
  vm.runInContext(fnSrc + '\nthis.f = releasePageUrlOf;', sb);
  assert.equal(sb.f('https://github.com/seekxu/workdaddy/releases/tag/v5.2.0.21', 'github'),
    'https://github.com/seekxu/workdaddy/releases/tag/v5.2.0.21');
  assert.equal(sb.f('https://cnb.cool/iseekxu/workdaddy/repository/archive/v5.2.0.21.zip', 'cnb'),
    'https://cnb.cool/iseekxu/workdaddy/-/releases', '源码包地址不能当发布页');
  assert.equal(sb.f('https://evil.example.com/releases', 'cnb'), 'https://cnb.cool/iseekxu/workdaddy/-/releases');
  assert.equal(sb.f(null, null), 'https://cnb.cool/iseekxu/workdaddy/-/releases');
  assert.equal(sb.f('http://cnb.cool/iseekxu/workdaddy/-/releases', 'github'), 'https://github.com/seekxu/workdaddy/releases');
  assert.equal(sb.f('https://cnb.cool/iseekxu/workdaddy/-/releases/tag/v5.2.0.21', 'cnb'),
    'https://cnb.cool/iseekxu/workdaddy/-/releases/tag/v5.2.0.21');
});

const MOCK_CS = `
using System;
using System.Collections;
using System.IO;
using System.Text;
public class MockResp {
  public int StatusCode; public Hashtable Headers = new Hashtable();
  public long ContentLength; public byte[] Body;
  public MockResp(int code, string loc, byte[] body, string cr) {
    StatusCode = code; Body = body; ContentLength = body.Length;
    if (loc != null) Headers["Location"] = loc; if (cr != null) Headers["Content-Range"] = cr;
  }
  public MemoryStream GetResponseStream() { return new MemoryStream(Body); }
  public void Close() {}
}
public class MockReq {
  public string Url; public string Method, UserAgent, Accept;
  public int Timeout, ReadWriteTimeout; public bool AllowAutoRedirect;
  public MockReq(string url) { Url = url; }
  public void AddRange(long n) {}
  static byte[] B(string s) { return Encoding.UTF8.GetBytes(s); }
  public object GetResponse() {
    if (Url.Contains("/chain")) return new MockResp(302, "https://cnb.cool/attach/9", B("<html><body>You are being <a href=\\"x\\">redirected</a>.</body></html>"), null);
    if (Url.Contains("/attach/9")) return new MockResp(302, "/cdn/pkg?token=1", new byte[0], null);
    if (Url.Contains("/cdn/pkg") || Url.Contains("objects.githubusercontent.com/o/a")) return new MockResp(200, null, B("REAL-PACKAGE-CONTENT"), null);
    if (Url.Contains("/gh")) return new MockResp(302, "https://objects.githubusercontent.com/o/a", new byte[0], null);
    if (Url.Contains("/evil")) return new MockResp(302, "https://evil.example.com/p", B("x"), null);
    if (Url.Contains("/noloc")) return new MockResp(302, null, B("<html>302</html>"), null);
    if (Url.Contains("/trunc")) { var r = new MockResp(200, null, B("1234567"), null); r.ContentLength = 500; return r; }
    if (Url.Contains("/api404")) return new MockResp(404, null, B("{\\"message\\":\\"仓库暂无 Release\\"}"), null);
    return new MockResp(404, null, B("unmapped mock url"), null);
  }
}
public static class MockHttpFactory { public static object Create(string url) { return new MockReq(url); } }
`;

test('真实 Windows PowerShell 通道跳过 302 HTML/空响应体、守住白名单并正确处理截断与 404', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = temporaryDir(t);
  const csPath = path.join(dir, 'mock.cs'), dllPath = path.join(dir, 'mock.dll');
  fs.writeFileSync(csPath, '﻿' + MOCK_CS, 'utf8');
  assert.equal(fs.readFileSync(csPath, 'utf8').charCodeAt(0), 0xFEFF);
  const compile = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -TypeDefinition (Get-Content -Raw -Encoding UTF8 -LiteralPath ${S.quotePowerShell(csPath)}) -OutputAssembly ${S.quotePowerShell(dllPath)}`], { encoding: 'utf8' });
  assert.equal(compile.status, 0, '测试替身编译失败: ' + compile.stderr);

  const wrapScript = (opts, getMode) => {
    const raw = getMode ? S.buildPowerShellGetScript(opts) : S.buildPowerShellDownloadScript(opts);
    return `Add-Type -Path ${S.quotePowerShell(dllPath)}\n` +
      raw.replace('[Net.HttpWebRequest]::Create($url)', '[MockHttpFactory]::Create($url)');
  };
  const sb = transportSandbox({
    spawn,
    buildPowerShellDownloadScript: (opts) => wrapScript(opts, false),
  });
  const getSrc = slice(daemon, 'function httpsGetPowerShell', '// 带超时的 HTTPS GET');
  vm.runInContext(getSrc + '\nthis.psGet = httpsGetPowerShell;', Object.assign(sb, { buildPowerShellGetScript: (opts) => wrapScript(opts, true) }));

  const dl = (name, url, maxBytes = 100000) =>
    sb.api.downloadUrlToFilePowerShell(url, path.join(dir, name), { maxBytes, resume: false }).then(
      (value) => ({ ok: true, value, text: fs.readFileSync(path.join(dir, name), 'utf8') }),
      (error) => ({ ok: false, error, exists: fs.existsSync(path.join(dir, name)) })
    );
  const [chain, gh, evil, noloc, trunc] = await Promise.all([
    dl('chain.exe', 'https://cnb.cool/chain'),
    dl('gh.exe', 'https://github.com/gh'),
    dl('evil.exe', 'https://github.com/evil'),
    dl('noloc.exe', 'https://github.com/noloc'),
    dl('trunc.exe', 'https://cnb.cool/trunc'),
  ]);
  assert.equal(chain.ok, true, chain.error && chain.error.message);
  assert.deepEqual([chain.text, chain.value.size, chain.value.resumed], ['REAL-PACKAGE-CONTENT', 20, false],
    'CNB 连续两次不抛异常 302（HTML 体→相对跳转→空体）必须跟到真实包体');
  assert.equal(gh.ok, true, gh.error && gh.error.message);
  assert.deepEqual([gh.text, gh.value.size], ['REAL-PACKAGE-CONTENT', 20], 'GitHub 302 空响应体不能被当空文件报错');
  assert.deepEqual([evil.ok, evil.exists, /白名单/.test(evil.error.message)], [false, false, true], '非白名单跳转必须在写盘前拒绝');
  assert.deepEqual([noloc.ok, noloc.exists], [false, false], '缺少 Location 的 302 不能写 HTML 也不能假装成功');
  assert.equal(trunc.ok, false);
  assert.ok(String((trunc.error || {}).message || '').includes('下载不完整'), 'Content-Length 未到齐按截断失败处理以便续传');

  const notFound = await sb.psGet('https://api.github.com/api404', 10000);
  assert.deepEqual([notFound.status, JSON.parse(notFound.body).message], [404, '仓库暂无 Release'], 'PowerShell 元数据请求必须保留 404 状态供源冷却');
});

function downloadInternalSandbox(dir, assetName, goodBytes, behavior) {
  const urlCNB = 'https://cnb.cool/o/r/releases/download/v5.2.0.21/' + assetName;
  const urlGithub = 'https://github.com/o/r/releases/download/v5.2.0.21/' + assetName;
  const checksumsUrl = 'https://cnb.cool/o/r/releases/download/v5.2.0.21/SHA256SUMS.txt';
  const updateState = {
    status: 'idle', assetName, dmgUrl: urlCNB, dmgSize: goodBytes.length, assetSha256: hashOf(goodBytes),
    dmgSha256: hashOf(goodBytes), checksumsUrl, downloaded: false, verified: false, packagePath: null,
    mirrors: [{ source: 'cnb', assetName, url: urlCNB, checksumsUrl }, { source: 'github', assetName, url: urlGithub, checksumsUrl }],
  };
  const calls = [];
  const fnSrc = slice(daemon, 'async function downloadUpdateWindowsInternal', 'function applyUpdateWindows');
  const mirrorSrc = slice(daemon, 'function updateDownloadMirrors', '/**\n * 逐个源尝试取 SHA256SUMS.txt');
  const sandbox = {
    fs, path, URL, updateState, UPDATE_DIR: dir, UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024, UPDATE_DOWNLOAD_ATTEMPTS: 3,
    validateAssetUrl: S.validateAssetUrl, verifySha256: S.verifySha256, log: () => {}, updateDebug: () => {},
    formatMegabytes: (n) => n + ' B', removeStaleUpdatePartials: () => {}, updateCachePayload: () => ({}),
    createDownloadProgressSampler: () => ({ stop() {} }),
    setTimeout: (fn) => setTimeout(fn, 0),
    downloadChecksumsMap: async () => ({ url: checksumsUrl, map: { [assetName]: hashOf(goodBytes) } }),
    downloadAssetWithFallback: async (url, dest) => { calls.push(url); return behavior(url, dest, calls.length); },
  };
  vm.createContext(sandbox);
  vm.runInContext(mirrorSrc + '\n' + fnSrc + '\nthis.run = downloadUpdateWindowsInternal;', sandbox);
  return { run: sandbox.run, calls, updateState, urlCNB, urlGithub };
}

test('某镜像返回 302 HTML 导致 SHA-256 不符时删脏卷并换下一个镜像，不终结整次更新', async (t) => {
  const dir = temporaryDir(t);
  const assetName = 'WorkDaddy-CN-Setup-5.2.0.21.exe';
  const good = Buffer.from('VALID-INSTALLER-BYTES-FOR-5.2.0.21');
  const htmlPart = '<html><body>You are being redirected</body></html>';
  const first = downloadInternalSandbox(dir, assetName, good, async (url, dest, attempt) => {
    if (attempt === 1) { assert.ok(url.includes('cnb.cool')); fs.writeFileSync(dest, htmlPart); return { size: htmlPart.length }; }
    assert.equal(fs.existsSync(dest), false, '哈希不符的毒化 .part 必须在重试前删除，不能带着 170 字节 HTML 续传');
    assert.ok(url.includes('github.com'), '第二次必须换到 GitHub 镜像');
    fs.writeFileSync(dest, good);
    return { size: good.length };
  });
  const resultPath = await first.run();
  assert.equal(first.updateState.verified, true);
  assert.equal(first.updateState.status, 'idle');
  assert.equal(fs.readFileSync(resultPath, 'utf8'), good.toString('utf8'));
  assert.equal(first.calls.length, 2);

  const second = downloadInternalSandbox(path.join(dir, 'case-network-fail'), assetName, good, async (url, dest) => {
    if (url.includes('cnb.cool')) throw new Error('下载失败 HTTP 503');
    fs.writeFileSync(dest, good);
    return { size: good.length };
  });
  await second.run();
  assert.equal(second.calls.length, 2, '首个镜像网络失败也应自动换源成功');
});

test('更新面板手动下载入口只打开官方 Release 页，直接失败重置进行中标记且中英文文案齐备', async () => {
  const manualBtn = { style: { display: 'none' } };
  const opened = [];
  const uiSrc = slice(inject, 'var DEFAULT_UPDATE_RELEASE_URL', 'function showUpdateCheckFailure');
  const sandbox = {
    URL, aboutPane: { querySelector: (sel) => (sel === '#wbs-update-manual-btn' ? manualBtn : null) },
    api: (endpoint, opts) => { opened.push({ endpoint, body: JSON.parse(opts.body) }); return Promise.resolve({ ok: true }); },
    root: null, toast: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(uiSrc + '\nthis.ui = { rememberUpdateReleaseUrl, showUpdateManualButton, openUpdateReleasePage };', sandbox);
  // 未拿到任何 releaseUrl 时直接点手动下载：默认打开国内可达的 CNB 发布页。
  sandbox.ui.openUpdateReleasePage();
  assert.equal(opened[0].body.url, 'https://cnb.cool/iseekxu/workdaddy/-/releases');
  sandbox.ui.showUpdateManualButton(true);
  assert.equal(manualBtn.style.display, '');
  sandbox.ui.rememberUpdateReleaseUrl('https://cnb.cool/iseekxu/workdaddy/-/releases/tag/v5.2.0.21');
  sandbox.ui.rememberUpdateReleaseUrl('https://evil.example.com/release');
  sandbox.ui.rememberUpdateReleaseUrl('https://github.com/seekxu/workdaddy/archive/refs/tags/v5.2.0.21.zip');
  sandbox.ui.openUpdateReleasePage();
  assert.equal(opened[1].endpoint, '/api/open-url');
  assert.equal(opened[1].body.url, 'https://cnb.cool/iseekxu/workdaddy/-/releases/tag/v5.2.0.21');
  sandbox.ui.showUpdateManualButton(false);
  assert.equal(manualBtn.style.display, 'none');

  // /api/update-download 直接返回 !ok（未进 pollUpdateProgress 的 settle）也必须释放 updateInProgress。
  const btn = { disabled: false, textContent: '立即更新' }, visibility = [];
  const startBox = {
    updateInProgress: false,
    aboutPane: { querySelector: (sel) => (sel === '#wbs-update-btn' ? btn : { querySelector: () => null }) },
    renderUpdateBar: () => {}, appendUpdateLog: () => {}, toast: () => {},
    formatUpdateFailure: (e, f) => (e && e.message) || f, pollUpdateProgress: () => new Promise(() => {}),
    rememberUpdateReleaseUrl: () => {}, showUpdateManualButton: (v) => visibility.push(v),
    api: () => Promise.resolve({ ok: false, error: '下载启动失败' }),
  };
  vm.createContext(startBox);
  const startSrc = slice(inject, 'function startUpdate() {', '// 轮询 /api/update-status 直到下载完成');
  vm.runInContext(startSrc + '\nthis.start = startUpdate;', startBox);
  startBox.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(startBox.updateInProgress, false, '启动下载失败后不得卡在 updateInProgress');
  assert.equal(btn.textContent, '重试更新');
  assert.deepEqual(visibility, [false, true], '开始时隐藏手动按钮，失败终态重新亮出');

  const dictSrc = slice(inject, 'var WBS_I18N_EN = {', 'function wbsIsBuiltinAutomation(');
  const i18nBox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(i18nBox);
  vm.runInContext(dictSrc, i18nBox);
  assert.equal(i18nBox.wbsTranslateString('手动下载', 'en'), 'Manual download');
  assert.doesNotMatch(i18nBox.wbsTranslateString('自动下载失败 可点手动下载从发布页获取安装包', 'en'), /[\u4e00-\u9fff]/);
});
