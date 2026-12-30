#!/usr/bin/env node
'use strict';

// 把已发布的 GitHub Release 同步到 CNB（cnb.cool/iseekxu/workdaddy）。
//
// 用法：`node tools/release/cnb-mirror.js <tag> <dir>`，需要 CNB_TOKEN
// （权限 repo-code:r、repo-release:rw）。<dir> 内是 `gh release download`
// 下载的发布资产以及 `release.json`（`gh release view --json
// name,body,isPrerelease`）。
//
// 上传顺序固定：先全部安装包，再 SHA256SUMS.txt，最后 update-manifest.json。
// 这样即使中途失败，清单也不会提前指向尚未上传的资产。同名附件覆盖上传，
// 重跑安全；只保留最新 KEEP 个 CNB 发行版。

const fs = require('node:fs');
const path = require('node:path');

const { MANIFEST_ASSET, VERSION_PATTERN } = require('./update-manifest.js');
const { parseUpdateManifest } = require('../../scripts/update-service.js');

const CNB_REPO = 'iseekxu/workdaddy';
const API_ORIGIN = 'https://api.cnb.cool';
const CHECKSUM_ASSET = 'SHA256SUMS.txt';
const RELEASE_INFO = 'release.json';
const DEFAULT_KEEP = 10;
const DEFAULT_PARALLEL = 4;
const DEFAULT_TARGET_COMMITISH = 'master';
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

const USAGE = [
  '用法: node tools/release/cnb-mirror.js <tag> <目录> [选项]',
  '',
  '  --repo <owner/repo>   CNB 目标仓库，默认 ' + CNB_REPO,
  '  --keep <n>            保留最新 n 个 CNB 发行版，默认 ' + DEFAULT_KEEP,
  '  --target <分支/提交>  创建发行版时的 target_commitish，默认 ' + DEFAULT_TARGET_COMMITISH,
  '  --dry-run             只校验资产与上传顺序，不请求 CNB API',
  '  --help                显示帮助',
].join('\n');

function parseRepo(value) {
  const text = String(value == null ? '' : value)
    .trim()
    .replace(/^https?:\/\/(?:api\.)?cnb\.cool\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const match = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new Error('--repo 需要 owner/repo 格式: ' + (text || '(空)'));
  return { owner: match[1], repo: match[2], fullName: match[1] + '/' + match[2] };
}

function versionFromTag(tag) {
  const raw = String(tag == null ? '' : tag).trim();
  const match = raw.match(/^v?(\d+\.\d+\.\d+(?:\.\d+)?)$/);
  if (!match || !VERSION_PATTERN.test(match[1])) {
    throw new Error('tag 格式无效: ' + (raw || '(缺失)'));
  }
  return match[1];
}

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    tag: '',
    dir: '',
    repo: env.CNB_REPO || CNB_REPO,
    keep: DEFAULT_KEEP,
    target: env.CNB_TARGET_COMMITISH || DEFAULT_TARGET_COMMITISH,
    token: env.CNB_TOKEN || '',
    dryRun: false,
    help: false,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(flag + ' 缺少取值');
      index++;
      return argv[index];
    };
    if (flag === '--repo') options.repo = next();
    else if (flag === '--keep') options.keep = next();
    else if (flag === '--target') options.target = next();
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag.startsWith('-')) throw new Error('未知选项: ' + flag);
    else positional.push(flag);
  }
  if (options.help) return options;
  if (positional.length !== 2) throw new Error('用法: node tools/release/cnb-mirror.js <tag> <目录>');
  options.tag = positional[0];
  options.dir = positional[1];
  options.repo = parseRepo(options.repo).fullName;
  options.keep = Number(options.keep);
  if (!Number.isInteger(options.keep) || options.keep < 1) throw new Error('--keep 必须是正整数');
  options.target = String(options.target || '').trim() || DEFAULT_TARGET_COMMITISH;
  versionFromTag(options.tag);
  return options;
}

function readReleaseInfo(dir) {
  const file = path.join(dir, RELEASE_INFO);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`无法读取 ${RELEASE_INFO}: ${error && error.message ? error.message : error}`);
  }
  return {
    name: String((raw && raw.name) || ''),
    body: String((raw && raw.body) || ''),
    isPrerelease: !!(raw && raw.isPrerelease),
  };
}

function manifestAssetNames(manifest) {
  const names = [];
  for (const platforms of Object.values((manifest && manifest.products) || {})) {
    for (const slots of Object.values(platforms || {})) {
      for (const entry of Object.values(slots || {})) {
        if (entry && typeof entry.asset === 'string' && !names.includes(entry.asset)) names.push(entry.asset);
      }
    }
  }
  return names;
}

// 读取并校验待上传目录；安装包按名称排序，校验文件与清单固定排在最后。
function planUploads(dir, tag) {
  const version = versionFromTag(tag);
  const root = path.resolve(String(dir || ''));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error('资产目录不存在: ' + (dir || '(空)'));
  const info = readReleaseInfo(root);
  const manifestPath = path.join(root, MANIFEST_ASSET);
  const checksumPath = path.join(root, CHECKSUM_ASSET);
  if (!fs.existsSync(checksumPath) || !fs.statSync(checksumPath).isFile()) throw new Error('缺少 ' + CHECKSUM_ASSET);
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) throw new Error('缺少 ' + MANIFEST_ASSET);
  const manifest = parseUpdateManifest(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest) throw new Error(MANIFEST_ASSET + ' 格式无效');
  if (manifest.version !== version) {
    throw new Error(`${MANIFEST_ASSET} 版本 ${manifest.version} 与 tag ${tag} 不一致`);
  }
  const manifestAssets = manifestAssetNames(manifest);
  if (!manifestAssets.length) throw new Error(MANIFEST_ASSET + ' 没有发布资产');
  const missing = manifestAssets.filter((name) => {
    const file = path.join(root, name);
    return !fs.existsSync(file) || !fs.statSync(file).isFile();
  });
  if (missing.length) throw new Error('资产目录缺少清单中的文件: ' + missing.join(', '));
  const packages = fs.readdirSync(root)
    .filter((name) => {
      if (name === RELEASE_INFO || name === MANIFEST_ASSET || name === CHECKSUM_ASSET) return false;
      return fs.statSync(path.join(root, name)).isFile();
    })
    .sort();
  return {
    tag,
    version,
    dir: root,
    info,
    manifest,
    packages,
    uploadOrder: packages.concat([CHECKSUM_ASSET, MANIFEST_ASSET]),
  };
}

// 按创建时间从新到旧排序后，保留前 keep 个；当前正在镜像的版本永不清理。
function releasesToPrune(releases, current, keep = DEFAULT_KEEP) {
  const list = Array.isArray(releases) ? releases : [];
  const newest = [...list].sort((a, b) => String(b && b.created_at || '').localeCompare(String(a && a.created_at || '')));
  return newest.slice(Math.max(0, keep)).filter((release) => release && release.tag_name !== current);
}

async function apiRequest({
  repo,
  token,
  fetchImpl = fetch,
  method = 'GET',
  requestPath,
  body,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const base = `${API_ORIGIN}/${repo}`;
  const url = String(requestPath).startsWith('https://') ? String(requestPath) : base + requestPath;
  const init = {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.cnb.api+json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetchImpl(url, init);
  if (response.status === 404 && method === 'GET') return null;
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`${method} ${requestPath}: HTTP ${response.status} ${text}`.trim());
    error.status = response.status;
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

async function withRetry(what, run, options = {}) {
  const attempts = Number(options.attempts) > 0 ? Number(options.attempts) : MAX_ATTEMPTS;
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Math.max(0, Number(options.delayMs)) : 5000;
  const warn = options.warn || console.warn;
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (error) {
      if (i >= attempts) throw error;
      warn(`${what}: ${error && error.message ? error.message : error}; 重试 (${i}/${attempts - 1})`);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs * i));
    }
  }
}

async function ensureRelease({ repo, token, tag, name, body, prerelease, target, fetchImpl, warn }) {
  const existing = await apiRequest({
    repo,
    token,
    fetchImpl,
    method: 'GET',
    requestPath: `/-/releases/tags/${encodeURIComponent(tag)}`,
  });
  if (existing && existing.id != null) {
    await apiRequest({
      repo,
      token,
      fetchImpl,
      method: 'PATCH',
      requestPath: `/-/releases/${existing.id}`,
      body: {
        name,
        body,
        prerelease: !!prerelease,
        make_latest: prerelease ? 'false' : 'true',
      },
    });
    if (warn) warn?.(`CNB 发行版 ${tag} 已存在，已更新说明`);
    return existing.id;
  }
  const created = await apiRequest({
    repo,
    token,
    fetchImpl,
    method: 'POST',
    requestPath: '/-/releases',
    body: {
      tag_name: tag,
      target_commitish: target || DEFAULT_TARGET_COMMITISH,
      name,
      body,
      prerelease: !!prerelease,
      make_latest: prerelease ? 'false' : 'true',
    },
  });
  if (!created || created.id == null) throw new Error('CNB 创建发行版未返回 id');
  return created.id;
}

function resolveVerifyUrl(repo, rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) throw new Error('CNB 上传响应缺少 verify_url');
  const url = /^https?:\/\//i.test(value)
    ? new URL(value)
    : new URL(value.startsWith('/') ? value : `/${value}`, API_ORIGIN);
  if (url.origin !== new URL(API_ORIGIN).origin) throw new Error('verify_url 不在 CNB API 域名: ' + value);
  return url.href;
}

async function uploadAsset({
  repo,
  token,
  releaseId,
  name,
  filePath,
  fetchImpl = fetch,
  openBlob = fs.openAsBlob,
  timeoutMs = UPLOAD_TIMEOUT_MS,
}) {
  const stat = fs.statSync(filePath);
  const target = await apiRequest({
    repo,
    token,
    fetchImpl,
    method: 'POST',
    requestPath: `/-/releases/${releaseId}/asset-upload-url`,
    body: { asset_name: name, size: stat.size, overwrite: true },
  });
  if (!target || !target.upload_url) throw new Error('CNB 上传响应缺少 upload_url');
  const uploadUrl = new URL(target.upload_url);
  if (uploadUrl.protocol !== 'https:') throw new Error('upload_url 必须使用 https: ' + uploadUrl.href);
  const verifyUrl = resolveVerifyUrl(repo, target.verify_url);
  const blob = await openBlob(filePath);
  const put = await fetchImpl(uploadUrl.href, {
    method: 'PUT',
    body: blob,
    headers: { 'content-type': 'application/octet-stream' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!put.ok) throw new Error(`PUT ${name}: HTTP ${put.status} ${await put.text()}`.trim());
  await apiRequest({ repo, token, fetchImpl, method: 'POST', requestPath: verifyUrl });
}

async function uploadPackages({ repo, token, releaseId, dir, names, fetchImpl, parallel, retry, log }) {
  const queue = [...names];
  let failed = false;
  const worker = async () => {
    while (!failed && queue.length) {
      const name = queue.shift();
      const filePath = path.join(dir, name);
      const started = Date.now();
      const mb = (fs.statSync(filePath).size / 1048576).toFixed(1);
      try {
        await withRetry(
          name,
          () => uploadAsset({ repo, token, releaseId, name, filePath, fetchImpl }),
          retry,
        );
      } catch (error) {
        failed = true;
        throw error;
      }
      if (log) log(`uploaded ${name} (${mb} MB, ${Math.round((Date.now() - started) / 1000)} s)`);
    }
  };
  const workers = Math.max(1, Math.min(Number(parallel) || DEFAULT_PARALLEL, queue.length || 1));
  await Promise.all(Array.from({ length: workers }, worker));
}

async function pruneReleases({ repo, token, current, keep, fetchImpl, retry, log, warn }) {
  const releases = await apiRequest({
    repo,
    token,
    fetchImpl,
    method: 'GET',
    requestPath: '/-/releases?page_size=100',
  });
  for (const old of releasesToPrune(releases || [], current, keep)) {
    await withRetry(
      `删除旧发行版 ${old.tag_name}`,
      () => apiRequest({
        repo,
        token,
        fetchImpl,
        method: 'DELETE',
        requestPath: `/-/releases/${old.id}`,
      }),
      retry,
    );
    try {
      await apiRequest({
        repo,
        token,
        fetchImpl,
        method: 'DELETE',
        requestPath: `/-/git/tags/${encodeURIComponent(old.tag_name)}`,
      });
    } catch (error) {
      if (warn) warn(`删除 CNB tag ${old.tag_name} 失败: ${error && error.message ? error.message : error}`);
    }
    if (log) log(`removed ${old.tag_name}`);
  }
}

async function mirrorRelease(options = {}) {
  const {
    tag,
    dir,
    repo = CNB_REPO,
    token,
    fetchImpl = fetch,
    keep = DEFAULT_KEEP,
    target = DEFAULT_TARGET_COMMITISH,
    parallel = DEFAULT_PARALLEL,
    log = console.log,
    warn = console.warn,
    retry = {},
  } = options;
  if (!token) throw new Error('未设置 CNB_TOKEN');
  const plan = planUploads(dir, tag);
  const name = plan.info.name || `WorkDaddy ${plan.version}`;
  const releaseId = await withRetry(
    `CNB 发行版 ${tag}`,
    () => ensureRelease({
      repo,
      token,
      tag,
      name,
      body: plan.info.body,
      prerelease: plan.info.isPrerelease,
      target,
      fetchImpl,
      warn,
    }),
    retry,
  );
  log(`[cnb] CNB release ${tag} (${releaseId}): uploading ${plan.uploadOrder.length} assets`);
  await uploadPackages({
    repo,
    token,
    releaseId,
    dir: plan.dir,
    names: plan.packages,
    fetchImpl,
    parallel,
    retry,
    log,
  });
  for (const nameToUpload of [CHECKSUM_ASSET, MANIFEST_ASSET]) {
    const filePath = path.join(plan.dir, nameToUpload);
    const mb = (fs.statSync(filePath).size / 1048576).toFixed(1);
    await withRetry(
      nameToUpload,
      () => uploadAsset({ repo, token, releaseId, name: nameToUpload, filePath, fetchImpl }),
      retry,
    );
    log(`uploaded ${nameToUpload} (${mb} MB)`);
  }
  await pruneReleases({ repo, token, current: tag, keep, fetchImpl, retry, log, warn });
  log(`[cnb] 同步完成: ${tag}，${plan.uploadOrder.length} 个资产`);
  return { tag, version: plan.version, releaseId, name, uploaded: plan.uploadOrder };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || console.log;
  const errorLog = deps.errorLog || console.error;
  let options;
  try {
    options = parseArgs(argv, deps.env || process.env);
  } catch (error) {
    errorLog(error.message);
    return 2;
  }
  if (options.help) {
    log(USAGE);
    return 0;
  }
  try {
    if (options.dryRun) {
      const plan = planUploads(options.dir, options.tag);
      log(`[cnb] 预演 ${options.tag}: ${plan.uploadOrder.length} 个资产 -> ${options.repo}`);
      for (const name of plan.uploadOrder) log('[cnb]   ' + name);
      return 0;
    }
    await mirrorRelease({
      ...options,
      fetchImpl: deps.fetchImpl,
      log,
      warn: deps.warn || console.warn,
    });
    return 0;
  } catch (error) {
    errorLog('[cnb] 发布失败 ' + (error && error.message ? error.message : error));
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = {
  CNB_REPO,
  API_ORIGIN,
  CHECKSUM_ASSET,
  RELEASE_INFO,
  DEFAULT_KEEP,
  DEFAULT_PARALLEL,
  DEFAULT_TARGET_COMMITISH,
  parseRepo,
  versionFromTag,
  parseArgs,
  planUploads,
  releasesToPrune,
  apiRequest,
  withRetry,
  ensureRelease,
  uploadAsset,
  mirrorRelease,
  main,
};
