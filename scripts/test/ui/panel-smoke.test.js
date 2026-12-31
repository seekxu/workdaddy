'use strict';

// 真实面板冒烟：拉起源码 daemon，请求独立应用页面并用 headless Chromium 执行脚本，
// 确认 DOM 真正渲染、图标可用且没有脚本启动错误。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');
const { browserCandidates, findBrowserExecutable } = require('../../standalone-window.js');

const ROOT = path.join(__dirname, '..', '..', '..');
// Windows 上 Edge 的 --dump-dom 在管道中不输出内容，优先使用 Chrome；其它平台沿用候选顺序。
const candidates = browserCandidates();
const browser = findBrowserExecutable([
  ...candidates.filter((file) => /chrome/i.test(path.basename(file))),
  ...candidates.filter((file) => !/chrome/i.test(path.basename(file))),
]);

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function getText(url, headers = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        bytes: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
  });
}

async function waitForFile(file, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return text;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('等待文件超时: ' + file);
}

async function waitForDaemon(port, token, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await getText(`http://127.0.0.1:${port}/api/status`, token ? { 'X-WorkDaddy-Token': token } : {});
      if (res.status === 200 && JSON.parse(res.body).ok) return;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('等待 daemon 启动超时');
}

function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
}

test('真实面板 headless 冒烟：daemon 面板渲染、页签齐全、图标可用且无启动错误', {
  skip: browser ? false : '未找到可用的 Chromium 浏览器',
}, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-panel-smoke-'));
  const port = await freePort();
  const env = {
    ...process.env,
    WBSWITCH_PROFILE: 'workbuddy-cn',
    WBSWITCH_DATA_DIR: dataDir,
    WBSWITCH_PORT: String(port),
    WBSWITCH_AUTH_FILE: path.join(dataDir, 'missing-auth.info'),
    WBSWITCH_APP_DIR: ROOT,
  };
  let child = null;
  t.after(() => {
    stopProcess(child);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  });
  child = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'scripts', 'daemon.js')], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  const apiToken = await waitForFile(path.join(dataDir, '.api-token'));
  const ticket = await waitForFile(path.join(dataDir, '.panel-ticket'));
  await waitForDaemon(port, apiToken);
  const base = `http://127.0.0.1:${port}`;
  const panelUrl = `${base}/panel?window=1&ticket=${encodeURIComponent(ticket)}`;
  const page = await getText(panelUrl);
  assert.equal(page.status, 200);
  const daemonSource = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');
  const versionMatch = daemonSource.match(/^const DAEMON_VERSION = '([^']+)';/m);
  assert.ok(versionMatch, 'scripts/daemon.js 中找不到 DAEMON_VERSION');
  const versionPattern = versionMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(page.body, new RegExp(`<title>WorkDaddy v${versionPattern}</title>`));
  const icon = await getText(`${base}/panel/icon.ico`);
  assert.equal(icon.status, 200, '源码运行面板图标不应 404');
  assert.match(String(icon.headers['content-type'] || ''), /image\/x-icon/i);
  assert.ok(icon.bytes.length > 1024);
  const theme = JSON.parse((await getText(`${base}/panel/theme`)).body);
  assert.equal(theme.ok, true);

  const chromeArgs = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--hide-scrollbars',
    `--user-data-dir=${path.join(dataDir, 'chrome-profile')}`,
    '--window-size=1280,900', '--virtual-time-budget=8000', '--dump-dom', panelUrl,
  ];
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) chromeArgs.unshift('--no-sandbox');
  const run = spawnSync(browser, chromeArgs, { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  assert.equal(run.error, undefined, '浏览器启动失败: ' + (run.error && run.error.message));
  assert.equal(run.status, 0, '浏览器退出异常: ' + String(run.stderr || '').slice(0, 500));
  const dom = String(run.stdout || '').replace(/<script[\s\S]*?<\/script>/gi, '');
  assert.match(dom, /data-wdd-standalone="1"/);
  assert.match(dom, /class="wbs-panel show"/);
  assert.ok((dom.match(/class="wbs-tab(?:\s|")/g) || []).length >= 6, '六个页签必须渲染');
  for (const tabKey of ['account', 'theme', 'sessions', 'automations', 'pc', 'about']) {
    assert.ok(dom.includes(`data-tab="${tabKey}"`), '缺少页签: ' + tabKey);
  }
  assert.match(dom, /class="wbs-pane active" data-pane="account"/, '账号页必须完成首屏渲染');
  assert.match(dom, /class="wbs-acct-toolbar"/, '账号工具栏必须渲染');
  assert.match(dom, /class="wbs-logout-btn"[^>]*data-act="logout"/, '账号页底部登录入口必须渲染');
  assert.match(String(run.stdout || ''), /<pre id="wdd-boot-log"><\/pre>/, '面板启动不应出现脚本错误');
});
