'use strict';
// Windows 进程发现边界：UTF-8 输出、版本化安装归属、中文 WMI 消失文本与进程名白名单接入。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const boundary = require('../../windows-process-boundary.js');
const root = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

test('原生进程查询强制 UTF-8 输出且单行执行', () => {
  const helper = path.win32.join('D:\\工具\\WorkDaddy\\scripts', 'windows-process-boundary.ps1');
  const command = boundary.buildNativeProcessQuery(helper, 'Get-CimInstance Win32_Process');
  assert.match(command, /^\[Console\]::OutputEncoding=\[System\.Text\.Encoding\]::UTF8; /);
  assert.ok(command.includes(helper));
  assert.ok(command.trimEnd().endsWith('ConvertTo-Json -Compress -Depth 4'));
  assert.doesNotMatch(command, /[\r\n]/);
});
test('进程名白名单覆盖 profiles.js 的全部实体进程名', () => {
  const { PROFILES } = require('../../profiles.js');
  const allowed = boundary.ALLOWED_WORKBUDDY_PROCESS_NAMES;
  assert.ok(allowed instanceof Set);
  for (const profile of Object.values(PROFILES)) {
    for (const name of profile.binaryNames || []) assert.ok(allowed.has(String(name).toLowerCase()), profile.id + ' 缺 ' + name);
  }
});
test('启动桩与 versions 子目录实体进程属于同一次安装', () => {
  const stub = 'D:\\HRSoftstore\\Install\\WorkBuddy\\WorkBuddy.exe';
  const app = 'D:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.12.3\\WorkBuddy-app.exe';
  assert.equal(boundary.sameWindowsInstall(stub, app), true);
  assert.equal(boundary.sameWindowsInstallPath('D:\\HRSoftstore\\Install\\WorkBuddy', 'D:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.12.3'), true);
  assert.equal(boundary.sameWindowsInstall(stub, 'D:\\Other\\WorkBuddy\\WorkBuddy.exe'), false);
  assert.equal(boundary.sameWindowsInstall(stub, 'D:\\HRSoftstore\\Install\\WorkBuddyX\\WorkBuddy.exe'), false);
  assert.equal(boundary.sameWindowsInstall(stub.toUpperCase(), stub), true);
  assert.equal(boundary.sameWindowsInstallPath('D:\\a\\b\\', 'D:\\A\\B'), true);
});
test('进程归属过滤接受同一次安装的版本化实体进程', { skip: process.platform !== 'win32' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-install-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installRoot = path.join(tmp, 'WorkBuddy');
  const files = {
    stub: path.join(installRoot, 'WorkBuddy.exe'),
    app: path.join(installRoot, 'versions', '5.12.3', 'WorkBuddy-app.exe'),
    foreign: path.join(tmp, 'Other', 'WorkBuddy', 'WorkBuddy-app.exe'),
    prefix: path.join(tmp, 'WorkBuddyX', 'WorkBuddy-app.exe'),
  };
  for (const file of Object.values(files)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); }
  const names = new Set(['workbuddy.exe', 'workbuddy-app.exe']);
  const processes = [
    { ProcessId: 11, Name: 'WorkBuddy.exe', ExecutablePath: files.stub },
    { ProcessId: 12, Name: 'WorkBuddy-app.exe', ExecutablePath: files.app },
    { ProcessId: 13, Name: 'WorkBuddy-app.exe', ExecutablePath: files.app },
    { ProcessId: 14, Name: 'WorkBuddy-app.exe', ExecutablePath: files.foreign },
    { ProcessId: 15, Name: 'WorkBuddy-app.exe', ExecutablePath: files.prefix },
  ];
  const verified = boundary.filterVerifiedWindowsProcesses(files.stub, processes, fs.realpathSync.native, names);
  assert.deepEqual(verified.map((item) => item.ProcessId), [11, 12, 13]);
  const running = boundary.selectRunningProfileBinary(names, processes.slice(0, 3), fs.realpathSync.native);
  assert.equal(path.win32.basename(running), 'WorkBuddy.exe');
  assert.throws(() => boundary.selectRunningProfileBinary(names, [processes[0], processes[3]], fs.realpathSync.native), /多个安装目录/);
});
test('中文 WMI「找不到」按进程已消失处理，其他不可读行仍失败关闭', () => {
  for (const text of ['找不到', '找不到 ', 'System.Management.Automation.RuntimeException: 找不到', 'Not found', '0x80041002']) {
    assert.equal(boundary.isCimObjectMissingText(text), true, text);
  }
  assert.equal(boundary.isCimObjectMissingText('找不到路径 C://workbuddy。'), false);
  assert.equal(boundary.isCimObjectMissingText('CIM 进程身份字段不完整'), false);
  const vanished = JSON.stringify([{ WorkDaddyProcessError: { Code: 'unreadable-process', Message: '找不到', ProcessId: 4242, Name: 'WorkBuddy-app.exe' } }]);
  const tolerated = boundary.parseCimProcessResultDetailed({ status: 0, stdout: vanished }, { allowTransientNotFound: true });
  assert.deepEqual([tolerated.complete, tolerated.processes.length, tolerated.errors.length], [true, 0, 0]);
  assert.equal(boundary.parseCimProcessResultDetailed({ status: 0, stdout: vanished }).complete, false);
  const broken = JSON.stringify([{ WorkDaddyProcessError: { Code: 'unreadable-process', Message: '无法确认 PID 99 的进程所有者', ProcessId: 99 } }]);
  const stillBroken = boundary.parseCimProcessResultDetailed({ status: 0, stdout: broken }, { allowTransientNotFound: true });
  assert.deepEqual([stillBroken.complete, stillBroken.errors.length], [false, 1]);
});
test('进程所有者走原生令牌查询，禁止恢复逐进程 DCOM GetOwner', () => {
  const helper = fs.readFileSync(path.join(root, 'windows-process-boundary.ps1'), 'utf8');
  assert.match(helper, /WorkDaddyNativeProcessOwner/);
  assert.match(helper, /OpenProcessToken/);
  assert.match(helper, /WORKDADDY_PROCESS_GONE/);
  assert.doesNotMatch(helper, /Invoke-CimMethod\s+-InputObject\s+\$Process\s+-MethodName\s+GetOwner/);
  assert.match(helper, /Test-CimProcessDisappearedError[\s\S]*WORKDADDY_PROCESS_GONE/);
});
test('daemon 与启动器校验路径接入同安装判定和进程名白名单', () => {
  const daemon = readSource('daemon.js');
  const launcher = readSource('win-launcher.js');
  for (const source of [daemon, launcher]) {
    assert.ok(source.includes('runningBin && !sameWindowsInstall(runningBin, envBin)'));
    assert.ok(source.includes('binary, enumeration.processes, fs.realpathSync.native, PROFILE_BINARY_NAMES'));
    assert.ok(!source.includes('PROFILE.customTarget ? PROFILE_BINARY_NAMES : null'));
  }
  assert.ok(daemon.includes('selectProfileBinary({'));
  assert.ok(daemon.includes("configuredTarget.clientType === 'official' || !recordsOwnData"));
  assert.ok(daemon.includes('[running] 无法确认客户端运行状态'));
  assert.ok(launcher.includes('!sameWindowsInstallPath(path.win32.dirname(item.path), path.win32.dirname(PROFILE.appPath))'));
});
test('独立应用模式不再解析注入安装根与可信注入来源', () => {
  const daemon = readSource('daemon.js');
  assert.doesNotMatch(daemon, /function injectionTrustProfile\(/);
  assert.doesNotMatch(daemon, /function injectionTargetConfig\(/);
  assert.doesNotMatch(daemon, /isTrustedInjectionUrl\(/);
});
