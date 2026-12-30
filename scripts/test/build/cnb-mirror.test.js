'use strict';

// CNB 镜像脚本：参数解析、资产顺序、发行版清理、接口调用与工作流接入。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  CNB_REPO,
  CHECKSUM_ASSET,
  RELEASE_INFO,
  DEFAULT_KEEP,
  DEFAULT_TARGET_COMMITISH,
  parseArgs,
  planUploads,
  releasesToPrune,
  ensureRelease,
  mirrorRelease,
} = require('../../../tools/release/cnb-mirror.js');
const { MANIFEST_ASSET } = require('../../../tools/release/update-manifest.js');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const VERSION = '1.8.0';
const TAG = 'v' + VERSION;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-cnb-mirror-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(dir, options = {}) {
  const version = options.version || VERSION;
  const packageNames = options.packages || [
    `WorkDaddy-CN-Portable-${version}.zip`,
    `WorkDaddy-CN-Setup-${version}.exe`,
  ];
  const products = {};
  for (const name of packageNames) {
    const slot = name.includes('-Setup-') ? 'setup' : 'portable';
    products['workbuddy-cn'] = products['workbuddy-cn'] || { windows: {} };
    products['workbuddy-cn'].windows[slot] = { asset: name, size: 10, sha256: 'a'.repeat(64) };
    fs.writeFileSync(path.join(dir, name), 'payload:' + name);
  }
  const manifest = { schema: 1, version, products };
  if (options.manifest !== false) {
    fs.writeFileSync(path.join(dir, MANIFEST_ASSET), JSON.stringify(manifest, null, 2));
  }
  if (options.checksum !== false) {
    fs.writeFileSync(path.join(dir, CHECKSUM_ASSET), packageNames.map((name) => 'a'.repeat(64) + '  ' + name).join('\n') + '\n');
  }
  fs.writeFileSync(path.join(dir, RELEASE_INFO), JSON.stringify({
    name: 'WorkDaddy ' + version,
    body: '# v' + version + '\n\n## 更新\n\n- 测试\n\n## 修复\n\n- 修复\n',
    isPrerelease: false,
  }));
  return { packageNames, manifest };
}

test('parseArgs 解析 CNB 镜像参数并拒绝非法输入', () => {
  const defaults = parseArgs([TAG, 'assets'], { CNB_TOKEN: 'tok' });
  assert.deepEqual(
    [defaults.tag, defaults.dir, defaults.repo, defaults.keep, defaults.target, defaults.token, defaults.dryRun],
    [TAG, 'assets', CNB_REPO, DEFAULT_KEEP, DEFAULT_TARGET_COMMITISH, 'tok', false],
  );
  const parsed = parseArgs(
    [TAG, 'assets', '--repo', 'https://cnb.cool/iseekxu/workdaddy', '--keep', '3', '--target', 'main', '--dry-run'],
    {},
  );
  assert.deepEqual([parsed.repo, parsed.keep, parsed.target, parsed.dryRun], [CNB_REPO, 3, 'main', true]);
  assert.equal(parseArgs(['--help'], {}).help, true);
  assert.throws(() => parseArgs([TAG], {}), /用法/);
  assert.throws(() => parseArgs(['bad', 'assets'], {}), /tag 格式无效/);
  assert.throws(() => parseArgs([TAG, 'assets', '--keep', '0'], {}), /正整数/);
  assert.throws(() => parseArgs([TAG, 'assets', '--repo', 'bad'], {}), /owner\/repo/);
  assert.throws(() => parseArgs([TAG, 'assets', '--bogus'], {}), /未知选项/);
});

test('planUploads 校验清单并把校验文件与清单排在最后', (t) => {
  const dir = tempDir(t);
  const { packageNames } = writeFixture(dir);
  const plan = planUploads(dir, TAG);
  assert.deepEqual(plan.packages, packageNames.slice().sort());
  assert.equal(plan.uploadOrder.at(-2), CHECKSUM_ASSET);
  assert.equal(plan.uploadOrder.at(-1), MANIFEST_ASSET);
  assert.ok(!plan.uploadOrder.includes(RELEASE_INFO));
  assert.equal(plan.version, VERSION);

  const missing = tempDir(t);
  writeFixture(missing, { checksum: false });
  assert.throws(() => planUploads(missing, TAG), /SHA256SUMS\.txt/);
  const wrongVersion = tempDir(t);
  writeFixture(wrongVersion, { version: '1.8.1' });
  assert.throws(() => planUploads(wrongVersion, TAG), /版本 1\.8\.1 与 tag v1\.8\.0 不一致/);
  const missingAsset = tempDir(t);
  writeFixture(missingAsset);
  fs.rmSync(path.join(missingAsset, 'WorkDaddy-CN-Setup-1.8.0.exe'));
  assert.throws(() => planUploads(missingAsset, TAG), /缺少清单中的文件/);
});

test('releasesToPrune 保留最新版本且永不清理当前正在镜像的版本', () => {
  const release = (n) => ({
    id: String(n),
    tag_name: `v0.1.${n}`,
    created_at: `2026-11-${String(n).padStart(2, '0')}T00:00:00Z`,
  });
  const releases = Array.from({ length: DEFAULT_KEEP + 3 }, (_, i) => release(i + 1)).reverse();
  assert.deepEqual(
    releasesToPrune(releases, `v0.1.${DEFAULT_KEEP + 3}`).map((r) => r.tag_name),
    ['v0.1.3', 'v0.1.2', 'v0.1.1'],
  );
  assert.deepEqual(releasesToPrune([release(1), release(2)], 'v0.1.2'), []);
  assert.deepEqual(releasesToPrune([release(1), release(2), release(3)], 'v0.1.1', 2), []);
});

function mockCnbFetch(events, { existingRelease = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const address = String(url);
    const method = init.method || 'GET';
    calls.push({ url: address, method, headers: init.headers || {}, body: init.body });
    if (address.includes('/-/releases/tags/')) {
      return existingRelease
        ? Response.json(existingRelease)
        : new Response('Not Found', { status: 404 });
    }
    if (address.endsWith('/-/releases') && method === 'POST') {
      events.push('create-release');
      return Response.json({ id: 'rel-1' });
    }
    if (/\/-\/releases\/[^/]+$/.test(address) && method === 'PATCH') {
      events.push('update-release');
      return Response.json({ id: existingRelease && existingRelease.id });
    }
    if (address.includes('/asset-upload-url')) {
      const body = JSON.parse(init.body);
      events.push('url:' + body.asset_name);
      return Response.json({
        upload_url: 'https://asset.cnb.test/' + encodeURIComponent(body.asset_name),
        verify_url: `https://api.cnb.cool/iseekxu/workdaddy/-/releases/rel-1/asset-upload-confirmation/tok/${encodeURIComponent(body.asset_name)}`,
      });
    }
    if (address.startsWith('https://asset.cnb.test/')) {
      events.push('put:' + decodeURIComponent(address.split('/').pop()));
      return new Response(null, { status: 204 });
    }
    if (address.includes('/asset-upload-confirmation/')) {
      events.push('verify:' + decodeURIComponent(address.split('/').pop()));
      return new Response(null, { status: 204 });
    }
    if (address.includes('/-/releases?page_size=100')) return Response.json([]);
    throw new Error('unexpected request: ' + method + ' ' + address);
  };
  return { fetchImpl, calls };
}

test('mirrorRelease 先传安装包，再传校验文件和清单，且 PUT 不带令牌', async (t) => {
  const dir = tempDir(t);
  const { packageNames } = writeFixture(dir);
  const events = [];
  const { fetchImpl, calls } = mockCnbFetch(events);
  const result = await mirrorRelease({
    tag: TAG,
    dir,
    repo: CNB_REPO,
    token: 'secret-token',
    fetchImpl,
    parallel: 1,
    retry: { attempts: 1, delayMs: 0 },
    log: () => {},
    warn: () => {},
  });
  assert.equal(result.releaseId, 'rel-1');
  assert.deepEqual(result.uploaded, [...packageNames.slice().sort(), CHECKSUM_ASSET, MANIFEST_ASSET]);
  const uploads = events.filter((event) => event.startsWith('url:'));
  assert.deepEqual(uploads, [
    ...packageNames.slice().sort().map((name) => 'url:' + name),
    'url:' + CHECKSUM_ASSET,
    'url:' + MANIFEST_ASSET,
  ]);
  assert.equal(events.at(-3), 'url:' + MANIFEST_ASSET);
  assert.equal(events.at(-2), 'put:' + MANIFEST_ASSET);
  assert.equal(events.at(-1), 'verify:' + MANIFEST_ASSET);
  const create = calls.find((call) => call.method === 'POST' && call.url.endsWith('/-/releases'));
  const createdBody = JSON.parse(create.body);
  assert.equal(createdBody.tag_name, TAG);
  assert.equal(createdBody.name, 'WorkDaddy ' + VERSION);
  assert.equal(createdBody.target_commitish, DEFAULT_TARGET_COMMITISH);
  const put = calls.find((call) => call.url.startsWith('https://asset.cnb.test/'));
  assert.equal(put.headers.authorization, undefined, '预签名上传地址不能携带 CNB 令牌');
});

test('ensureRelease 复用已有发行版并更新说明', async () => {
  const events = [];
  const { fetchImpl, calls } = mockCnbFetch(events, {
    existingRelease: { id: 'rel-old', tag_name: TAG },
  });
  const id = await ensureRelease({
    repo: CNB_REPO,
    token: 'secret-token',
    tag: TAG,
    name: 'WorkDaddy ' + VERSION,
    body: 'new body',
    prerelease: false,
    target: DEFAULT_TARGET_COMMITISH,
    fetchImpl,
  });
  assert.equal(id, 'rel-old');
  assert.deepEqual(events, ['update-release']);
  const patch = calls.find((call) => call.method === 'PATCH');
  const body = JSON.parse(patch.body);
  assert.equal(body.body, 'new body');
  assert.equal(body.name, 'WorkDaddy ' + VERSION);
  assert.equal(body.make_latest, 'true');
});

test('CNB 镜像工作流接入 Release 并在缺少令牌时跳过', () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const mirror = read('.github/workflows/cnb-mirror.yml');
  assert.match(mirror, /workflow_call:/);
  assert.match(mirror, /workflow_dispatch:/);
  assert.match(mirror, /environment: release/);
  assert.match(mirror, /secrets\.CNB_TOKEN/);
  assert.match(mirror, /skip=true/);
  assert.match(mirror, /Only Release assets are mirrored/);
  assert.doesNotMatch(mirror, /Sync refs to CNB|git push --force|HEAD:refs\/heads\/master/);
  assert.match(mirror, /gh release download "\$TAG"/);
  assert.match(mirror, /--json name,body,isPrerelease/);
  assert.match(mirror, /node tools\/release\/cnb-mirror\.js "\$TAG" assets/);
  const workflow = read('.github/workflows/release.yml');
  const start = workflow.indexOf('\n  cnb-mirror:\n');
  assert.ok(start > 0, '发布工作流需要 cnb-mirror job');
  const job = workflow.slice(start);
  assert.match(job, /needs: \[plan, release\]/);
  assert.match(job, /if: needs\.plan\.outputs\.release == 'true'/);
  assert.match(job, /uses: \.\/\.github\/workflows\/cnb-mirror\.yml/);
  assert.match(job, /with:\n\s+tag: \$\{\{ needs\.plan\.outputs\.tag \}\}/);
  assert.match(job, /secrets: inherit/);
});
