'use strict';

// 图标容器字节格式、安装目录判定，以及图标编辑器命名/弹窗/选中态回归。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createAvatarIcon, buildIco, buildIcns, ICO_SIZES, ICNS_ENTRIES } = require('../../avatar-icon.js');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function png(size, marker = 0) {
  const tail = Buffer.alloc(8);
  tail.writeUInt32BE(size, 0);
  tail.writeUInt16BE(marker, 4);
  tail.writeUInt16BE(0xffff, 6);
  return Buffer.concat([PNG_SIGNATURE, tail]);
}
function entriesOf(buffer) {
  return Array.from({ length: buffer.readUInt16LE(4) }, (_, i) => {
    const at = 6 + i * 16;
    return { width: buffer[at], height: buffer[at + 1], planes: buffer.readUInt16LE(at + 4), bpp: buffer.readUInt16LE(at + 6), bytes: buffer.readUInt32LE(at + 8), offset: buffer.readUInt32LE(at + 12) };
  });
}
function chunksOf(buffer) {
  const out = [];
  for (let at = 8; at + 8 <= buffer.length;) {
    const length = buffer.readUInt32BE(at + 4);
    if (length < 8 || at + length > buffer.length) break;
    out.push({ type: buffer.toString('ascii', at, at + 4), length, data: buffer.subarray(at + 8, at + length) });
    at += length;
  }
  return out;
}
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function makeFile(file, data = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
test('buildIco 头合法、条目按尺寸升序去重、载荷偏移连续', () => {
  const first = png(16, 1);
  const ico = buildIco([
    { size: 256, png: png(256, 3) }, { size: 16, png: first }, { size: 16, png: png(16, 2) },
    { size: 32, png: png(32, 6) }, { size: 24, png: png(24, 4) }, { size: 512, png: png(512, 5) },
    { size: 16, png: Buffer.from('not-a-png') },
  ]);
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 3]);
  const list = entriesOf(ico);
  assert.deepEqual(list.map((entry) => entry.width), [16, 32, 0]);
  assert.deepEqual(list.map((entry) => entry.height), [16, 32, 0]);
  assert.ok(list.every((entry) => entry.planes === 1 && entry.bpp === 32));
  let expected = 6 + list.length * 16;
  for (const entry of list) {
    assert.equal(entry.offset, expected);
    expected += entry.bytes;
  }
  assert.equal(expected, ico.length);
  assert.deepEqual(ico.subarray(list[0].offset, list[0].offset + list[0].bytes), first);
  assert.deepEqual(ico.subarray(list[2].offset, list[2].offset + list[2].bytes), png(256, 3));
});
test('buildIco 无合法条目返回 null，尺寸表每项都可入包', () => {
  assert.equal(buildIco([]), null);
  assert.equal(buildIco(null), null);
  assert.equal(buildIco([{ size: 16, png: Buffer.from('nope') }]), null);
  assert.equal(buildIco([{ size: 96, png: png(96) }]), null);
  assert.deepEqual(ICO_SIZES, [16, 32, 48, 64, 128, 256]);
  for (const size of ICO_SIZES) {
    const ico = buildIco([{ size, png: png(size) }]);
    assert.equal(ico.readUInt16LE(4), 1);
    assert.equal(entriesOf(ico)[0].width, size >= 256 ? 0 : size);
  }
});
test('buildIcns 生成排序的 ic07/ic08/ic09 条目并跳过缺失尺寸', () => {
  assert.deepEqual(ICNS_ENTRIES, [[128, 'ic07'], [256, 'ic08'], [512, 'ic09']]);
  const icns = buildIcns([{ size: 512, png: png(512, 5) }, { size: 128, png: png(128, 1) }, { size: 256, png: png(256, 2) }]);
  assert.equal(icns.toString('ascii', 0, 4), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  const chunks = chunksOf(icns);
  assert.deepEqual(chunks.map((chunk) => chunk.type), ['ic07', 'ic08', 'ic09']);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [png(128, 1).length + 8, png(256, 2).length + 8, png(512, 5).length + 8]);
  assert.deepEqual(chunks[2].data, png(512, 5));

  const no256 = buildIcns([{ size: 128, png: png(128, 1) }, { size: 512, png: png(512, 5) }]);
  assert.deepEqual(chunksOf(no256).map((chunk) => chunk.type), ['ic07', 'ic09']);
  assert.equal(no256.readUInt32BE(4), no256.length);
  assert.equal(buildIcns([]), null);
  assert.equal(buildIcns([{ size: 16, png: png(16) }, { size: 64, png: png(64) }]), null);
});
test('isWindowsInstall 只认带运行时且有启动器或 profile-id 的安装目录，容忍 versions 层级', (t) => {
  const dir = tempDir(t);
  const make = (sub, files) => {
    const scripts = path.join(dir, sub, 'scripts');
    for (const file of files) makeFile(path.join(scripts, file), 'MZ');
    return scripts;
  };

  const dataDir = path.join(dir, 'data');
  const gitScripts = make('repo', ['profile-id.txt', 'runtime/node/node.exe']);
  makeFile(path.join(dir, 'repo', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  makeFile(path.join(dir, 'repo', 'WorkDaddyLauncher.exe'), 'MZ');
  const gitIcon = createAvatarIcon({ dataDir, scriptsDir: gitScripts });
  assert.equal(gitIcon.isWindowsInstall(), false);
  const noRuntime = path.join(dir, 'no-runtime', 'scripts');
  makeFile(path.join(noRuntime, 'profile-id.txt'), 'workdaddy\n');
  makeFile(path.join(dir, 'no-runtime', 'WorkDaddyLauncher.exe'), 'MZ');
  assert.equal(createAvatarIcon({ dataDir, scriptsDir: noRuntime }).isWindowsInstall(), false);
  assert.equal(gitIcon.isWindowsInstall(path.join(dir, 'elsewhere')), false);
  const portableScripts = make('portable', ['runtime/node/node.exe']);
  makeFile(path.join(dir, 'portable', 'WorkDaddyLauncher.exe'), 'MZ');
  const portable = createAvatarIcon({ dataDir, scriptsDir: portableScripts });
  assert.equal(portable.isWindowsInstall(), true);
  assert.equal(portable.winInstallDir(), path.join(dir, 'portable'));
  const versionScripts = make('versions-install/versions/1.2.3', ['runtime/node/node.exe', 'profile-id.txt']);
  const versioned = createAvatarIcon({ dataDir, scriptsDir: versionScripts });
  assert.equal(versioned.isWindowsInstall(), true);
  assert.equal(versioned.winInstallDir(), path.join(dir, 'versions-install', 'versions', '1.2.3'));
  const bareScripts = make('bare', ['runtime/node/node.exe']);
  assert.equal(createAvatarIcon({ dataDir, scriptsDir: bareScripts }).isWindowsInstall(), false);
});
test('启动器原件备份按安装目录区分且路径稳定', (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, 'data');
  const a = createAvatarIcon({ dataDir, scriptsDir: path.join(dir, 'a', 'scripts') });
  const b = createAvatarIcon({ dataDir, scriptsDir: path.join(dir, 'b', 'scripts') });
  assert.notEqual(a.launcherBackupPath(), b.launcherBackupPath());
  assert.equal(a.launcherBackupPath(), a.launcherBackupPath());
  assert.equal(path.dirname(a.launcherBackupPath()), path.join(dataDir, 'avatar-icon'));
  assert.match(path.basename(a.launcherBackupPath()), /^launcher-original-[0-9a-f]{8}\.exe$/);
});

test('开发目录形态下应用图标不写 scripts 内的 ico，提示指向便携包', async (t) => {
  const dir = tempDir(t);
  const rootDir = path.join(dir, 'repo');
  const scripts = path.join(rootDir, 'scripts');
  makeFile(path.join(rootDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  makeFile(path.join(scripts, 'profile-id.txt'), 'workdaddy\n');
  makeFile(path.join(rootDir, 'WorkDaddyLauncher.exe'), 'MZ');
  const factoryIco = Buffer.from('factory-ico');
  makeFile(path.join(scripts, 'WorkDaddy.ico'), factoryIco);

  const dataDir = path.join(dir, 'data');
  const icon = createAvatarIcon({ dataDir, scriptsDir: scripts, platform: 'win32' });
  icon.save({ pngs: [{ size: 256, png: png(256, 1) }], config: { expr: 'smile' } });
  assert.ok(fs.existsSync(path.join(dataDir, 'avatar-icon', 'WorkDaddy.ico')));

  const result = await icon.apply({ cdpPort: 0 });
  assert.equal(result.platforms.windows, false);
  assert.deepEqual(fs.readFileSync(path.join(scripts, 'WorkDaddy.ico')), factoryIco);
  assert.ok(result.notes.includes('当前目录不替换程序图标，便携包里点生成才会生效'));
  for (const note of result.notes) {
    assert.doesNotMatch(note, /源码树|开发树|\.git|runtime|[（(]|\*|[“”‘’「」『』]|[\u4e00-\u9fff][：:][\u4e00-\u9fff]/);
  }
});

// 图标编辑器：命名统一为 Daddy 与图标，只改程序图标，删除需确认并恢复默认。
const ROOT = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(ROOT, 'scripts/inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadI18n() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sb = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sb);
  vm.runInContext(injectSource.slice(start, end), sb);
  return sb;
}

const i18n = loadI18n();
const en = (value) => i18n.wbsTranslateString(value, 'en');

test('表情名、色名与提示文案在国际版都有英文译文', () => {
  const names = ['自定义 Daddy 图标', '图标', '图标预览', '编辑图标', '添加图标', '自定义图标', '删除图标', '生成图标', '生成中', 'Daddy 色', 'Daddy 原色', '表情', '天线球色', '经典', '微笑', '开心', '眨眼', '酷', '思考', '爱心', '困倦', '专注', '暖白', '冷白', '米白', '粉白', '紫白', '银白', '青白', '奶油', '薄荷白', '天蓝白', '柠檬白', '玫瑰白', '珊瑚红', '琥珀橙', '柠黄', '青柠', '薄荷绿', '青绿', '天蓝', '靛蓝', '紫', '需要重启资源管理器', '今后不再提示'];
  for (const name of names) assert.doesNotMatch(en(name), /[\u4e00-\u9fff]/, name + ' 缺少英文译文');
  assert.equal(en('紫白'), 'Lilac white');
  assert.equal(en('天蓝白'), 'Sky white');
});

test('图标编辑器统一使用 Daddy 与图标叫法', () => {
  for (const legacy of ['自定义机器人头像', "'机器人色'", "avatarTr('生成头像')", "avatarTr('头像预览')", "avatarTr('自定义 Daddy 头像')", 'title="编辑头像"', 'title="添加头像"', 'title="删除头像"']) {
    assert.ok(!injectSource.includes(legacy), '旧叫法不该残留：' + legacy);
  }
  for (const key of ["avatarTr('自定义 Daddy 图标')", "avatarTr('Daddy 色')", "'Daddy 原色'", '<div class="wbs-pcard-title">图标</div>', "avatarTr('生成图标')", "avatarTr('图标预览')", 'title="编辑图标"', 'title="删除图标"']) {
    assert.ok(injectSource.includes(key), '缺少文案：' + key);
  }
});

test('图标卡只改程序图标，门禁只看 programIcon', () => {
  assert.ok(!injectSource.includes('user-menu-trigger-avatar'), '图标卡不能碰用户头像容器');
  assert.ok(!injectSource.includes("setAttribute('data-wbs-avatar-app'"), '不能往用户头像挂图');
  assert.match(injectSource, /function applyAvatar\(\) \{\n      if \(CAPS\.programIcon === false \|\| !avatarLibrary\) return;/);
  assert.doesNotMatch(injectSource, /if \(CAPS\.nativeComposer \|\| !avatarLibrary\) return;/);
  assert.match(injectSource, /if \(hasProgramIcon\) applyAvatar\(\);/);
  const applyBlock = injectSource.slice(injectSource.indexOf('function applyAvatar()'), injectSource.indexOf('图标上传按钮'));
  assert.ok(applyBlock.includes('wbs-avatar-preset'));
  assert.ok(applyBlock.includes('input.value === (avatarPendingPick || saved.selected)'));
  assert.ok(injectSource.includes("document.querySelectorAll('[data-wbs-avatar-app]')"), '旧版本残留要清理');
});

test('重启提示与删除确认走统一弹窗，删除后恢复默认图标', () => {
  const gate = injectSource.slice(injectSource.indexOf('function gateIconChange('), injectSource.indexOf('function pushAvatarIcon('));
  assert.ok(gate.includes("mask.id = 'wbs-icon-gate-mask'"));
  assert.ok(gate.includes('wbs-modal-mask') && gate.includes('wbs-modal-btn'));
  assert.ok(!gate.includes('#1f2026') && !gate.includes('#e9e9ee'));
  assert.ok(gate.includes("avatarTr('需要重启资源管理器')"));
  const confirm = injectSource.slice(injectSource.indexOf('function confirmAvatarDelete('), injectSource.indexOf('function deleteAvatarIcon('));
  assert.ok(confirm.includes("mask.id = 'wbs-avatar-delete-mask'"));
  assert.ok(confirm.includes('data-avatar-delete-act="ok"'));
  assert.ok(confirm.includes('onOk()'));
  assert.ok(!confirm.includes('avatarLibrary.remove'), '取消路径不能删数据');
  assert.ok(injectSource.includes("requestAvatarDelete(removeAvatar.getAttribute('data-avatar-delete'))"));
  const remove = injectSource.slice(injectSource.indexOf('function deleteAvatarIcon('), injectSource.indexOf('var ICON_HINT_KEY'));
  for (const marker of ['restoreAvatarProgramIcon({ silent: true })', 'restartPending = true', 'finishIconChange()', '图标已删除 程序图标已恢复默认']) assert.ok(remove.includes(marker), '删除流程缺少 ' + marker);
});

test('选中态跟随待切换项，动效与无障碍标记齐全', () => {
  assert.ok(injectSource.includes('var avatarPendingPick = '));
  const handler = injectSource.slice(injectSource.indexOf("if (t && t.name === 'wbs-avatar-preset')"), injectSource.indexOf("if (t && t.id === 'wbs-theme-file')"));
  assert.ok(handler.indexOf('avatarPendingPick = nextPick') < handler.indexOf('gateIconChange('));
  assert.ok(handler.includes("avatarPendingPick = '';"));
  for (const re of [/\.wbs-avatar-editor-face\{[^}]*transition:transform \.18s/, /\.wbs-avatar-editor-face\.is-active\{[^}]*animation:wbs-avatar-pick/, /\.wbs-avatar-editor-swatch\{[^}]*transition:transform \.18s/, /\.wbs-avatar-editor-swatch\.is-active\{[^}]*animation:wbs-avatar-pop/]) assert.match(injectSource, re);
  for (const marker of ['@keyframes wbs-avatar-pick', '@keyframes wbs-avatar-pop', '@media (prefers-reduced-motion:reduce){.wbs-avatar-editor-face', 'grid-template-columns:repeat(7,minmax(0,1fr))', 'aria-pressed="false"', "b.setAttribute('aria-pressed', on ? 'true' : 'false')"]) assert.ok(injectSource.includes(marker), '缺少样式或无障碍标记：' + marker);
});
