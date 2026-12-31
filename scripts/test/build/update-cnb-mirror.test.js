'use strict';

// 更新源统一为 GitHub 元数据 + CNB 镜像：候选派生顺序、下载地址与白名单。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const S = require('../../update-service.js');

const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const slice = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界不存在: ' + start);
  return src.slice(i, j);
};

function loadMirrorHelpers() {
  const constants = slice(daemon, 'const UPDATE_REPO', 'const UPDATE_API');
  const helpers = slice(daemon, 'function makeCnbMirrorRelease', '// 清单文件很小');
  const sandbox = { process: { env: {} } };
  vm.createContext(sandbox);
  vm.runInContext(constants + '\n' + helpers + '\nthis.api = { UPDATE_SOURCES, UPDATE_CNB_SOURCE, makeCnbMirrorRelease, applyMirrorCandidates };', sandbox);
  return sandbox;
}

test('更新元数据只请求 GitHub，不再保留 Gitee 更新源', () => {
  const { api } = loadMirrorHelpers();
  assert.equal(Array.from(api.UPDATE_SOURCES, (source) => source.id).join(','), 'github');
  assert.equal(api.UPDATE_SOURCES[0].api, 'https://api.github.com/repos/seekxu/workdaddy/releases/latest');
  assert.equal(api.UPDATE_CNB_SOURCE.id, 'cnb');
  assert.equal(api.UPDATE_CNB_SOURCE.downloadRoot, 'https://cnb.cool/iseekxu/workdaddy/-/releases/download');
  assert.equal(api.UPDATE_CNB_SOURCE.releaseRoot, 'https://cnb.cool/iseekxu/workdaddy/-/releases/tag');
});

test('CNB 镜像候选复用 GitHub Release 元数据并把资产地址改写到 CNB', async () => {
  const sandbox = loadMirrorHelpers();
  const rel = {
    tag_name: 'v1.8.0',
    html_url: 'https://github.com/seekxu/workdaddy/releases/tag/v1.8.0',
    body: '# v1.8.0',
    assets: [
      {
        name: 'WorkDaddy-CN-Setup-1.8.0.exe',
        size: 123,
        digest: 'sha256:' + 'a'.repeat(64),
        browser_download_url: 'https://github.com/seekxu/workdaddy/releases/download/v1.8.0/WorkDaddy-CN-Setup-1.8.0.exe',
      },
      {
        name: 'SHA256SUMS.txt',
        size: 45,
        browser_download_url: 'https://github.com/seekxu/workdaddy/releases/download/v1.8.0/SHA256SUMS.txt',
      },
    ],
  };
  const mirror = sandbox.api.makeCnbMirrorRelease(rel);
  assert.equal(mirror.html_url, 'https://cnb.cool/iseekxu/workdaddy/-/releases/tag/v1.8.0');
  assert.equal(
    Array.from(mirror.assets, (asset) => asset.browser_download_url).join('\n'),
    [
      'https://cnb.cool/iseekxu/workdaddy/-/releases/download/v1.8.0/WorkDaddy-CN-Setup-1.8.0.exe',
      'https://cnb.cool/iseekxu/workdaddy/-/releases/download/v1.8.0/SHA256SUMS.txt',
    ].join('\n')
  );
  assert.equal(mirror.assets[0].size, 123);
  assert.equal(mirror.assets[0].digest, 'sha256:' + 'a'.repeat(64));
  assert.equal(rel.assets[0].browser_download_url, 'https://github.com/seekxu/workdaddy/releases/download/v1.8.0/WorkDaddy-CN-Setup-1.8.0.exe', '不能修改原始 GitHub Release 对象');

  sandbox.makeUpdateCandidate = (source, release, order) => ({ source, rel: release, order });
  sandbox.fetchUpdateManifest = async () => null;
  sandbox.applyManifestCandidate = async (source, release, candidate) => ({ ...candidate, manifestSource: source.id });
  const candidates = await sandbox.api.applyMirrorCandidates({ id: 'github' }, rel, 0);
  assert.equal(candidates.map((candidate) => candidate.source.id).join(','), 'cnb,github', 'CNB 镜像作为优先下载源');
  assert.equal(candidates.map((candidate) => candidate.order).join(','), '0,1');
  assert.equal(candidates[0].rel.assets[0].browser_download_url.startsWith('https://cnb.cool/'), true);
  assert.equal(candidates[1].rel.assets[0].browser_download_url.startsWith('https://github.com/'), true);
  assert.equal(candidates.map((candidate) => candidate.manifestSource).join(','), 'cnb,github');
});

test('下载地址白名单放行 CNB 及其 CDN，拒绝已下线的 Gitee 镜像', () => {
  for (const url of [
    'https://github.com/seekxu/workdaddy/releases/download/v1.8.0/a.exe',
    'https://objects.githubusercontent.com/a.exe',
    'https://cnb.cool/iseekxu/workdaddy/-/releases/download/v1.8.0/a.exe',
    'https://asset.cnb.cool/assets/token',
    'https://api.cnb.cool/iseekxu/workdaddy/-/releases/latest',
  ]) assert.equal(S.validateAssetUrl(url), true, url);
  for (const url of [
    'https://gitee.com/seekxu/workdaddy/releases/download/v1.8.0/a.exe',
    'https://files.gitee.com/a.exe',
    'https://evil.example.com/a.exe',
    'http://cnb.cool/a.exe',
  ]) assert.equal(S.validateAssetUrl(url), false, url);
});
