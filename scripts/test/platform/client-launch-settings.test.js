'use strict';
// 启动参数设置（后台节流 / 软件渲染）与 CodeBuddy 启动时带上次项目工作区。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readClientLaunchSettings, setClientLaunchSettings, getClientLaunchArgs, BACKGROUND_THROTTLING_ARGS } = require('../../client-launch-settings.js');
const {
  decodeFolderUri,
  isTempCodeBuddyWorkspace,
  pickLaunchWorkspace,
  getCodeBuddyLaunchWorkspaceArgs,
} = require('../../codebuddy-launch-workspace.js');

const PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const THROTTLING_ARGS = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];
const SOFTWARE_ARGS = ['--disable-gpu', '--use-gl=angle', '--use-angle=swiftshader-webgl', '--enable-unsafe-swiftshader'];
const AI_DEFAULT = { softwareRenderingSupported: true, softwareRendering: false, backgroundThrottlingSupported: true, backgroundThrottling: true };
const OTHER_DEFAULT = { softwareRenderingSupported: false, softwareRendering: false, backgroundThrottlingSupported: true, backgroundThrottling: true };
const UNSUPPORTED = { softwareRenderingSupported: false, softwareRendering: false, backgroundThrottlingSupported: false, backgroundThrottling: false };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launch-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const defaultFor = (profileId) => (profileId === 'workbuddy-ai' ? AI_DEFAULT : OTHER_DEFAULT);
const settingsPath = (dir) => path.join(dir, 'client-launch-settings.json');

test('Windows 下四个产品默认关闭后台节流，设置与参数一致', (t) => {
  const dir = tempDir(t);
  for (const profileId of PROFILES) {
    assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), THROTTLING_ARGS, profileId);
    assert.deepEqual(readClientLaunchSettings(dir, profileId, 'win32'), defaultFor(profileId), profileId);
  }
  assert.deepEqual(BACKGROUND_THROTTLING_ARGS, THROTTLING_ARGS);
  assert.equal(fs.existsSync(settingsPath(dir)), false, '缺省不依赖本地设置文件');
});
test('darwin 与 linux 不支持这些设置且不追加参数', (t) => {
  const dir = tempDir(t);
  for (const platform of ['darwin', 'linux']) {
    for (const profileId of PROFILES) {
      assert.deepEqual(getClientLaunchArgs(dir, profileId, platform), [], profileId);
      assert.deepEqual(readClientLaunchSettings(dir, profileId, platform), UNSUPPORTED);
      assert.throws(() => setClientLaunchSettings(dir, profileId, { backgroundThrottling: false }, platform), /当前客户端不支持此兼容设置/);
      assert.throws(() => setClientLaunchSettings(dir, profileId, { softwareRendering: true }, platform), /当前客户端不支持此兼容设置/);
    }
  }
});
test('Windows 下关闭后台节流后参数为空，重新开启恢复默认', (t) => {
  const dir = tempDir(t);
  for (const profileId of PROFILES) {
    assert.deepEqual(setClientLaunchSettings(dir, profileId, { backgroundThrottling: false }, 'win32'), { ...defaultFor(profileId), backgroundThrottling: false });
    assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { softwareRendering: false, backgroundThrottling: false }, '只持久化白名单布尔值');
    assert.deepEqual(setClientLaunchSettings(dir, profileId, { backgroundThrottling: true }, 'win32'), defaultFor(profileId));
    assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), THROTTLING_ARGS);
  }
});
test('workbuddy-ai 软件渲染与后台节流开关互相独立，其它产品不支持软件渲染', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { softwareRendering: true }, 'win32'), { ...AI_DEFAULT, softwareRendering: true });
  assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), THROTTLING_ARGS.concat(SOFTWARE_ARGS));
  assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { backgroundThrottling: false }, 'win32'), { ...AI_DEFAULT, softwareRendering: true, backgroundThrottling: false });
  assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), SOFTWARE_ARGS);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8')), { softwareRendering: true, backgroundThrottling: false });
  assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { softwareRendering: false }, 'win32'), { ...AI_DEFAULT, backgroundThrottling: false });
  assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), []);
  fs.writeFileSync(settingsPath(dir), JSON.stringify({ softwareRendering: true }));
  for (const profileId of PROFILES.filter((id) => id !== 'workbuddy-ai')) {
    assert.deepEqual(readClientLaunchSettings(dir, profileId, 'win32'), OTHER_DEFAULT);
    assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), THROTTLING_ARGS);
    assert.throws(() => setClientLaunchSettings(dir, profileId, { softwareRendering: true }, 'win32'), /当前客户端不支持软件渲染设置/);
  }
});
test('非法设置值不写坏文件，损坏文件回退默认，返回数组独立', (t) => {
  const dir = tempDir(t);
  for (const body of [null, [], 'x']) assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', body, 'win32'), /设置内容无效/);
  assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', {}, 'win32'), /没有可保存的设置项/);
  for (const body of [{ softwareRendering: 'true' }, { softwareRendering: 1 }, { softwareRendering: null }]) {
    assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', body, 'win32'), /软件渲染开关值必须是布尔值/);
  }
  for (const body of [{ backgroundThrottling: 'false' }, { backgroundThrottling: 0 }, { backgroundThrottling: null }]) {
    assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-cn', body, 'win32'), /后台节流开关值必须是布尔值/);
  }
  assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-cn', { backgroundThrottling: false, softwareRendering: true }, 'win32'), /当前客户端不支持软件渲染设置/);
  assert.equal(fs.existsSync(settingsPath(dir)), false);
  const first = getClientLaunchArgs(dir, 'workbuddy-ai', 'win32');
  first.push('--injected-flag');
  assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), THROTTLING_ARGS);
  fs.writeFileSync(settingsPath(dir), '{broken');
  assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-ai', 'win32'), AI_DEFAULT);
  assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), THROTTLING_ARGS);
  assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-cn', 'win32'), OTHER_DEFAULT);
});

// CodeBuddy 空窗口会生成 ~/CodeBuddy/<时间戳>-<随机码> 工作区；
// 启动器必须优先带上上次真正打开过的项目文件夹。
test('识别 CodeBuddy 空窗口生成的临时工作区', () => {
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\20261211075919-3elex7cj'), true);
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\20261211075919-3ELEX7CJ'), true);
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\Claw'), false);
  assert.equal(isTempCodeBuddyWorkspace('E:\\TraeDaddy'), false);
});

test('folderUri 解码失败时返回空串而不是抛错', () => {
  assert.equal(decodeFolderUri('file:///e%3A/TraeDaddy'), 'e:/TraeDaddy');
  assert.equal(decodeFolderUri('https://example.com'), '');
  assert.equal(decodeFolderUri('file:///%E0%A4%A'), '');
});

test('取最近一个真实存在的项目文件夹 跳过临时工作区和已删除目录', () => {
  const storage = {
    backupWorkspaces: {
      folders: [
        { folderUri: 'file:///c%3A/Users/u/CodeBuddy/20261210221153-k2z967jy' },
        { folderUri: 'file:///e%3A/WorkDaddy' },
        { folderUri: 'file:///c%3A/Users/u/CodeBuddy/20261211075919-3elex7cj' },
        { folderUri: 'file:///e%3A/TraeDaddy' },
      ],
    },
  };
  assert.equal(pickLaunchWorkspace(storage, () => true), 'e:/TraeDaddy', '最新的真实项目优先');
  assert.equal(pickLaunchWorkspace(storage, (p) => p === 'e:/WorkDaddy'), 'e:/WorkDaddy', '最后一个已删除时回退');
  assert.equal(pickLaunchWorkspace({ backupWorkspaces: { folders: [] } }, () => true), '', '没有候选时返回空');
});

test('三端启动脚本都带上次项目，四个产品包共用同一构建清单', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  const profiles = require('../../profiles.js');
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('codebuddy-launch-workspace.js'), '新模块必须进入四个包的运行清单');
  assert.match(read('scripts/win-launcher.js'), /getCodeBuddyLaunchWorkspaceArgs\(PROFILE\.userDataRoot/, 'Windows 启动器接上新模块');
  const macApp = read('scripts/macos-app-shell/launcher');
  assert.match(macApp, /codebuddy-launch-workspace\.js/, 'macOS 应用壳接上新模块');
  assert.match(macApp, /--platform=darwin/, 'macOS 传 darwin');
  assert.match(read('scripts/relaunch.sh'), /--platform=darwin/, 'macOS 命令行启动同样处理');
  assert.match(read('scripts/relaunch-linux.sh'), /--platform=linux/, 'Linux 启动脚本同样处理');
  const products = Object.keys(profiles.BUILD_PRODUCTS || {});
  assert.deepEqual(products.sort(), ['codebuddy-cn', 'codebuddy-intl', 'workbuddy-ai', 'workbuddy-cn'], '四个产品包都要覆盖');
});

test('读取 userData 下的窗口备份，拼出启动参数', () => {
  const { pathToFileURL } = require('node:url');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launch-ws-'));
  try {
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const storage = {
      backupWorkspaces: {
        folders: [
          { folderUri: pathToFileURL(path.join(root, 'CodeBuddy', '20261211075919-3elex7cj')).href },
          { folderUri: pathToFileURL(project).href },
        ],
      },
    };
    const globalStorage = path.join(root, 'User', 'globalStorage');
    fs.mkdirSync(globalStorage, { recursive: true });
    fs.writeFileSync(path.join(globalStorage, 'storage.json'), JSON.stringify(storage));
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'win32'), [project.replace(/\\/g, '/')]);
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'darwin'), [project.replace(/\\/g, '/')], 'macOS 同样带上次项目');
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'linux'), [project.replace(/\\/g, '/')], 'Linux 同样带上次项目');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
