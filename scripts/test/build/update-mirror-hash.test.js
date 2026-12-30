'use strict';

// 更新镜像哈希一致性锁：GitHub 与 CNB 上的同名安装包可能是分别构建的（哈希不同）。
// 下载器必须按「各源自己公布的 SHA-256」校验，换源时丢弃不属于同一份文件的残卷。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const test = require('node:test'), vm = require('node:vm');
const S = require('../../update-service.js');

const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const slice = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界必须存在: ' + start);
  return src.slice(i, j);
};
const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tag = 'v5.2.0.22';
const assetName = 'WorkDaddy-CN-Runtime-5.2.0.22.zip';
const urlOf = (host) => `https://${host}/o/r/releases/download/${tag}/${assetName}`;

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-mirror-hash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sandboxFor(dir, { first, mirrors, checksumsUrl, existingPart, existingOrigin }) {
  const updateState = {
    status: 'idle', assetName, dmgUrl: first.url, dmgSize: first.size, assetSha256: first.sha256,
    dmgSha256: first.sha256, checksumsUrl, downloaded: false, verified: false, packagePath: null,
    source: first.source, mirrors,
  };
  const partPath = path.join(dir, assetName + '.part');
  if (existingPart) {
    fs.writeFileSync(partPath, existingPart);
    if (existingOrigin) fs.writeFileSync(partPath + '.json', JSON.stringify({ sha256: existingOrigin }));
  }
  const calls = [];
  const logs = [];
  const sandbox = {
    fs, path, URL, updateState, UPDATE_DIR: dir, UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024, UPDATE_DOWNLOAD_ATTEMPTS: 3,
    validateAssetUrl: S.validateAssetUrl, verifySha256: S.verifySha256, log: (line) => logs.push(String(line)),
    updateDebug: () => {}, formatMegabytes: (n) => n + ' B', removeStaleUpdatePartials: () => {},
    updateCachePayload: () => ({}), createDownloadProgressSampler: () => ({ stop() {} }),
    setTimeout: (fn) => setTimeout(fn, 0),
    downloadChecksumsMap: async () => ({ url: checksumsUrl, map: { [assetName]: first.sha256 } }),
    downloadAssetWithFallback: async (url, dest) => {
      calls.push({ url, existing: fs.existsSync(dest) ? fs.statSync(dest).size : 0 });
      const mirror = mirrors.find((item) => item.url === url);
      const behavior = mirror && mirror.behavior;
      if (behavior) return behavior(dest);
      fs.writeFileSync(dest, mirror.bytes);
      return { size: mirror.bytes.length };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(slice(daemon, 'function updateDownloadMirrors', '/**\n * 逐个源尝试取 SHA256SUMS.txt') + '\n' +
    slice(daemon, 'async function downloadUpdateWindowsInternal', 'function applyUpdateWindows') +
    '\nthis.run = downloadUpdateWindowsInternal;', sandbox);
  return { run: sandbox.run, calls, updateState, logs, partPath };
}

function divergentMirrors(githubBytes, cnbBytes, overrides = {}) {
  const mirror = (source, bytes) => Object.assign({
    source, assetName, bytes, url: urlOf(source === 'github' ? 'github.com' : 'cnb.cool'),
    checksumsUrl: `https://${source === 'github' ? 'github.com' : 'cnb.cool'}/o/r/releases/download/${tag}/SHA256SUMS.txt`,
    size: bytes.length, sha256: hashOf(bytes),
  }, overrides[source] || {});
  return [mirror('github', githubBytes), mirror('cnb', cnbBytes)];
}

test('两个源分别构建哈希不同：GitHub 中断后换 CNB 必须丢弃残卷并按 CNB 自己的哈希校验', async (t) => {
  const dir = temporaryDir(t);
  const githubBytes = Buffer.alloc(4000, 0x11);
  const cnbBytes = Buffer.alloc(3000, 0x22);
  const mirrors = divergentMirrors(githubBytes, cnbBytes, { github: { behavior: (dest) => {
    fs.writeFileSync(dest, githubBytes.subarray(0, 1200));
    throw new Error('下载中断 socket hang up');
  } } });
  const box = sandboxFor(dir, {
    first: mirrors[0], mirrors, checksumsUrl: mirrors[0].checksumsUrl,
  });
  const result = await box.run();
  assert.equal(box.calls.length, 2, '第二次尝试必须换到 CNB');
  assert.ok(box.calls[1].url.includes('cnb.cool'));
  assert.equal(box.calls[1].existing, 0, 'GitHub 的残卷不得接到 CNB 的字节前续传');
  assert.equal(hashOf(fs.readFileSync(result)), hashOf(cnbBytes), '落盘的必须是完整的一份 CNB 包');
  assert.equal(box.updateState.assetSha256, hashOf(cnbBytes), '安装前复核使用的必须是实际下载那一份的哈希');
  assert.equal(box.updateState.verified, true);
  assert.equal(fs.existsSync(box.partPath + '.json'), false, '来源记录在成功后必须清除');
  assert.ok(box.logs.some((line) => line.includes('哈希不一致')), '两源哈希不一致必须留日志便于排查发布问题');
});

test('上次由 CNB 下到一半的残卷：本次从 GitHub 起步时不得续传，直接丢弃重下', async (t) => {
  const dir = temporaryDir(t);
  const githubBytes = Buffer.alloc(2000, 0x33);
  const cnbBytes = Buffer.alloc(2500, 0x44);
  const mirrors = divergentMirrors(githubBytes, cnbBytes);
  const box = sandboxFor(dir, {
    first: mirrors[0], mirrors, checksumsUrl: mirrors[0].checksumsUrl,
    existingPart: cnbBytes.subarray(0, 900), existingOrigin: hashOf(cnbBytes),
  });
  await box.run();
  assert.equal(box.calls[0].existing, 0, '哈希组不同的残卷必须丢弃');
  assert.equal(hashOf(fs.readFileSync(path.join(dir, assetName))), hashOf(githubBytes));
});

test('已下载完成的包只要匹配任一官方源的哈希就直接复用，不重复下载', async (t) => {
  const dir = temporaryDir(t);
  const githubBytes = Buffer.alloc(1500, 0x55);
  const cnbBytes = Buffer.alloc(1800, 0x66);
  const mirrors = divergentMirrors(githubBytes, cnbBytes);
  const finalPath = path.join(dir, assetName);
  fs.writeFileSync(finalPath, cnbBytes);
  const box = sandboxFor(dir, { first: mirrors[0], mirrors, checksumsUrl: mirrors[0].checksumsUrl });
  assert.equal(await box.run(), finalPath);
  assert.equal(box.calls.length, 0);
  assert.equal(box.updateState.assetSha256, hashOf(cnbBytes));
});

test('两源哈希一致时仍照常跨源续传，不误删残卷', async (t) => {
  const dir = temporaryDir(t);
  const bytes = Buffer.alloc(5000, 0x77);
  const mirrors = divergentMirrors(bytes, bytes, { github: { behavior: (dest) => {
    fs.writeFileSync(dest, bytes.subarray(0, 2000));
    throw new Error('下载中断');
  } }, cnb: { behavior: (dest) => {
    const existing = fs.statSync(dest).size;
    fs.appendFileSync(dest, bytes.subarray(existing));
    return { size: bytes.length };
  } } });
  const box = sandboxFor(dir, { first: mirrors[0], mirrors, checksumsUrl: mirrors[0].checksumsUrl });
  const result = await box.run();
  assert.equal(box.calls[1].existing, 2000, '同一份文件的残卷必须保留续传');
  assert.equal(hashOf(fs.readFileSync(result)), hashOf(bytes));
  assert.equal(box.logs.some((line) => line.includes('哈希不一致')), false);
});

test('过期清理识别残卷来源记录文件，且不删除正在续传的那一份', (t) => {
  const dir = temporaryDir(t);
  const old = Date.now() - 25 * 60 * 60 * 1000;
  const keep = path.join(dir, 'A.zip.part');
  const keepOrigin = path.join(dir, 'A.zip.part.json');
  const stale = path.join(dir, 'B.zip.part.json');
  const other = path.join(dir, 'notes.json');
  for (const file of [keep, keepOrigin, stale, other]) {
    fs.writeFileSync(file, '{}');
    fs.utimesSync(file, new Date(old), new Date(old));
  }
  const sandbox = { fs, path, log: () => {} };
  vm.createContext(sandbox);
  vm.runInContext(slice(daemon, 'function removeStaleUpdatePartials', '// 下载安装包。支持 HTTP Range 续传') +
    '\nthis.clean = removeStaleUpdatePartials;', sandbox);
  sandbox.clean(dir, ['A.zip.part']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['A.zip.part', 'A.zip.part.json', 'notes.json']);
});
