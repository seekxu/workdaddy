'use strict';

// 渲染日志独立分文件、去堆栈、重复合并、独立轮转与脱敏。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8');

function logSinkBlock() {
  const start = daemonSource.indexOf('// [log-sink] begin');
  const end = daemonSource.indexOf('// [log-sink] end');
  assert.ok(start >= 0 && end > start, 'daemon.js 必须保留日志写入块标记');
  return daemonSource.slice(start, end + '// [log-sink] end'.length);
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSandbox(t, options = {}) {
  const dataDir = options.dataDir || tempDir(t, 'wd-log-sink-');
  const timers = [];
  const exitHandlers = [];
  const sandbox = {
    fs: options.fs || fs,
    path,
    DATA_DIR: dataDir,
    PROFILE: { name: 'WorkDaddy', id: 'workbuddy-cn' },
    logFile: (dir) => path.join(dir, 'daemon.log'),
    redactDiagnosticText: options.redactDiagnosticText || ((value, max = 2500) => String(value == null ? '' : value).slice(0, max)),
    setTimeout: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
    process: { env: options.env || {}, on: (event, handler) => { if (event === 'exit') exitHandlers.push(handler); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(logSinkBlock() + '\nthis.__api = { log, logRendererEvent, flushLogBufferSync, rendererLogFile };', sandbox);
  return { api: sandbox.__api, dataDir, timers, exitHandlers };
}

test('渲染日志独立成文件且默认去掉堆栈', (t) => {
  const box = createSandbox(t);
  box.api.log('[api] 请求异常');
  box.api.logRendererEvent('error', '[layout] view "agent-mail" already registered\n    at registerView (app.js:1:1)');
  box.api.flushLogBufferSync();
  const mainLog = fs.readFileSync(path.join(box.dataDir, 'daemon.log'), 'utf8');
  const rendererLog = fs.readFileSync(path.join(box.dataDir, 'daemon-renderer.log'), 'utf8');
  assert.match(mainLog, /\[api\] 请求异常/);
  assert.doesNotMatch(mainLog, /\[renderer:error\]/);
  assert.match(rendererLog, /\[renderer:error\] \[layout\] view "agent-mail" already registered/);
  assert.doesNotMatch(rendererLog, /at registerView/);
  assert.doesNotMatch(rendererLog, /\[api\] 请求异常/);
  assert.equal(box.api.rendererLogFile(box.dataDir), path.join(box.dataDir, 'daemon-renderer.log'));
  assert.equal(box.exitHandlers.length, 1);
});

test('相同渲染错误在冷却窗口内合并，调试模式保留完整堆栈', (t) => {
  const box = createSandbox(t);
  for (let i = 0; i < 5; i += 1) box.api.logRendererEvent('error', '[layout] could not register view');
  box.api.flushLogBufferSync();
  let text = fs.readFileSync(path.join(box.dataDir, 'daemon-renderer.log'), 'utf8');
  assert.equal((text.match(/\[renderer:error\] \[layout\] could not register view/g) || []).length, 1);
  const dedupeTimers = box.timers.filter((timer) => timer.ms === 60 * 1000);
  assert.equal(dedupeTimers.length, 1);
  dedupeTimers[0].fn();
  box.api.flushLogBufferSync();
  text = fs.readFileSync(path.join(box.dataDir, 'daemon-renderer.log'), 'utf8');
  assert.match(text, /冷却期内重复 5 次/);

  const debug = createSandbox(t, { env: { WORKDADDY_RENDERER_DEBUG: '1' } });
  debug.api.logRendererEvent('error', 'TypeError: boom\n    at foo (app.js:1:1)');
  debug.api.logRendererEvent('error', 'TypeError: boom\n    at foo (app.js:1:1)');
  debug.api.flushLogBufferSync();
  const debugText = fs.readFileSync(path.join(debug.dataDir, 'daemon-renderer.log'), 'utf8');
  assert.match(debugText, /at foo \(app\.js:1:1\)/);
  assert.equal((debugText.match(/\[renderer:error\] TypeError: boom/g) || []).length, 2);
});

test('渲染日志独立轮转，不移动主日志', (t) => {
  const dataDir = tempDir(t, 'wd-log-rotate-');
  const mainLogPath = path.join(dataDir, 'daemon.log');
  const rendererLogPath = path.join(dataDir, 'daemon-renderer.log');
  fs.writeFileSync(mainLogPath, 'main existing\n');
  fs.writeFileSync(rendererLogPath, 'old renderer line\n');
  const fsProxy = {
    ...fs,
    statSync(target, options) {
      if (String(target) === rendererLogPath) return { size: 10 * 1024 * 1024 + 1 };
      return fs.statSync(target, options);
    },
  };
  const box = createSandbox(t, { dataDir, fs: fsProxy });
  for (let i = 0; i < 100; i += 1) box.api.logRendererEvent('error', 'unique-error-' + i);
  box.api.flushLogBufferSync();
  assert.equal(fs.readFileSync(rendererLogPath + '.1', 'utf8'), 'old renderer line\n');
  assert.match(fs.readFileSync(rendererLogPath, 'utf8'), /unique-error-99/);
  assert.equal(fs.existsSync(mainLogPath + '.1'), false);
  assert.equal(fs.readFileSync(mainLogPath, 'utf8'), 'main existing\n');
});

test('渲染日志写入前脱敏，合并表达到上限后仍继续落盘', (t) => {
  const box = createSandbox(t, {
    redactDiagnosticText: (value, max = 4000) => String(value == null ? '' : value).replace(/token=[^&\s]+/g, 'token=[redacted]').slice(0, max),
  });
  box.api.logRendererEvent('error', 'request failed token=supersecret');
  for (let i = 0; i < 300; i += 1) box.api.logRendererEvent('warning', 'unique-noise-' + i);
  box.api.flushLogBufferSync();
  const text = fs.readFileSync(path.join(box.dataDir, 'daemon-renderer.log'), 'utf8');
  assert.match(text, /token=\[redacted\]/);
  assert.doesNotMatch(text, /supersecret/);
  assert.match(text, /unique-noise-299/);
});

test('渲染日志通道保留独立文件与脱敏入口，宿主 CDP 事件已移除', () => {
  assert.match(daemonSource, /rendererLogFile: rendererLogFile\(DATA_DIR\)/);
  assert.doesNotMatch(daemonSource, /logRendererEvent\(type, args\.join\(' '\)\)/);
});
