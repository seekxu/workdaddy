'use strict';

// macOS 与 Linux 独立应用窗口：启动入口 窗口身份 图标与分发校验。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

test('macOS 与 Linux 同样以独立应用窗口启动 不再依赖调试端口或页面注入', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  const win = require('../../standalone-window.js');
  // Linux 应用窗口用按产品区分的 WM_CLASS 与桌面菜单项匹配 任务栏显示产品图标
  assert.equal(win.standaloneWindowWmClass('workbuddy-cn'), 'workdaddy-workbuddy-cn');
  assert.equal(win.standaloneWindowWmClass('codebuddy-intl'), 'workdaddy-codebuddy-intl');
  assert.equal(win.standaloneWindowWmClass(''), 'workdaddy');
  assert.equal(win.standaloneWindowWmClass('../../Bad Name'), 'workdaddy-badname');
  const linuxArgs = win.buildBrowserArgs({ port: 47832, profileDir: '/tmp/wdd', platform: 'linux', profileId: 'workbuddy-ai' });
  assert.ok(linuxArgs.includes('--app=http://127.0.0.1:47832/panel?window=1'));
  assert.ok(linuxArgs.includes('--class=workdaddy-workbuddy-ai'), 'Linux 应用窗口需带产品 WM_CLASS');
  const winArgs = win.buildBrowserArgs({ port: 47832, profileDir: 'C:\\tmp\\wdd', platform: 'win32', profileId: 'workbuddy-ai' });
  assert.ok(!winArgs.some((item) => item.startsWith('--class=')), 'Windows 不需要 --class');
  // macOS 与 Linux 都能发现常见的 Chromium 内核浏览器 以应用窗口模式打开面板
  const macCandidates = win.browserCandidates({}, 'darwin');
  for (const marker of ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser']) {
    assert.ok(macCandidates.some((item) => item.includes(marker)), `macOS 候选缺少 ${marker}`);
  }
  const linuxCandidates = win.browserCandidates({}, 'linux');
  for (const marker of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge', '/snap/bin/chromium']) {
    assert.ok(linuxCandidates.some((item) => item.includes(marker)), `Linux 候选缺少 ${marker}`);
  }
  // 三端启动入口统一走 standalone-window.js 并传 profile 供 Linux 匹配窗口身份
  const entrypoints = [
    'macos-app-shell/launcher',
    'relaunch.sh',
    'relaunch-linux.sh',
    'install.sh',
    'install-linux.sh',
  ];
  for (const name of entrypoints) {
    const src = read(name);
    assert.match(src, /standalone-window\.js" --port "\$UI_PORT" --data-dir "\$DATA_DIR" --profile "\$PROFILE"/, `${name} 未以独立窗口方式启动面板`);
    assert.ok(!src.includes('--remote-debugging-port'), `${name} 不应再以调试端口重启宿主`);
  }
  // macOS / Linux 启动脚本不再分配或落盘 CDP 端口
  for (const name of ['relaunch.sh', 'relaunch-linux.sh', 'macos-app-shell/launcher']) {
    const src = read(name);
    assert.ok(!src.includes('resolve_cdp_port') && !src.includes('probe_cdp_port') && !src.includes('cdp-port.json'), `${name} 仍残留 CDP 端口探测`);
  }
  // Linux 桌面入口与发行包按产品声明窗口 WM_CLASS 并携带窗口图标
  const deb = read('../tools/build/build-linux-deb.sh');
  assert.ok(deb.includes('StartupWMClass=workdaddy-$profile'), 'Linux 桌面入口缺少窗口 WM_CLASS 声明');
  assert.ok(deb.includes('standalone-window.js') && deb.includes('scripts/WorkDaddy.ico'), 'Linux 发行包未校验独立窗口模块或窗口图标');
  assert.ok(deb.includes('cp release/WorkDaddy.ico "$COMMON_SCRIPTS/WorkDaddy.ico"') && deb.includes('cp scripts/WorkDaddy.ico "$COMMON_SCRIPTS/WorkDaddy.ico"'), 'Linux 发行包需复制窗口图标');
  assert.ok(!deb.includes('Local CDP integration'), 'Debian 包描述不应再写 CDP 集成');
  const mac = read('../tools/build/build-mac-dmg.sh');
  assert.ok(mac.includes('cp release/WorkDaddy.ico "$APP/Contents/Resources/scripts/WorkDaddy.ico"') && mac.includes('cp scripts/WorkDaddy.ico "$APP/Contents/Resources/scripts/WorkDaddy.ico"'), 'macOS 应用包需复制窗口图标');
  const desktop = read('install-desktop-linux.sh');
  assert.ok(desktop.includes('StartupWMClass=$wm') && desktop.includes('workdaddy-workbuddy-cn'), 'Linux 桌面快捷方式需声明窗口 WM_CLASS');
  const workflow = fs.readFileSync(path.join(ROOT, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(workflow.includes('缺少 standalone-window.js') && workflow.includes('缺少窗口图标'), 'macOS 发布校验需覆盖独立窗口模块与图标');
});
