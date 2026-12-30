'use strict';

// C4 回归：四个产品（workdaddy / workdaddyai / codedaddycn / codedaddy）同源运行时里，
// 面向用户的文案不能把产品名写死成 WorkDaddy，否则 CodeDaddy 用户会看到 WorkDaddy。
// 产品名的唯一来源是 profiles.js 的 PROFILES[id].appName，这里做两件事：
//   1) 扫描 7 个源文件，除逐条登记的白名单（协议标识 / 文件名 / 注释）外不允许再出现
//      把 'WorkDaddy' 直接拼进字符串的写法，白名单条目必须写清理由且不得失效；
//   2) 用 PROFILES 数据驱动纯函数断言：传入 codebuddy profile 时的动态文案必须是 CodeDaddy。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..', '..', '..');
const { PROFILES } = require('../../profiles.js');
const automation = require('../../automation.js');
const persona = require('../../persona.js');
const secureTransfer = require('../../secure-transfer.js');
const { sanitizeSessionCopyError } = require('../../session-copy-error.js');
const boundary = require('../../windows-process-boundary.js');

// win-launcher.js 是有副作用的 CLI 入口（require 即执行启动流程），只做源码扫描。
const SOURCE_FILES = [
  'scripts/automation.js',
  'scripts/persona.js',
  'scripts/secure-transfer.js',
  'scripts/session-copy-error.js',
  'scripts/windows-process-boundary.js',
  'scripts/win-launcher.js',
  'scripts/client-temp.js',
];

// 逐条白名单：只放协议标识、日志/文件名标识、协议字段名。任何一条被删掉都会让
// 「白名单不得失效」断言失败，避免白名单随改名腐烂成假放行。
const WHITELIST = [
  {
    file: 'scripts/automation.js',
    snippet: 'minWorkDaddyVersion',
    reason: '任务 requires 的协议字段名，跨版本识别内置任务依赖，属于协议标识而非文案',
  },
  {
    file: 'scripts/secure-transfer.js',
    snippet: "'WorkDaddy-'",
    reason: 'exportType 前缀（导出报文类型标识），改了会让旧导出文件无法打开',
  },
  {
    file: 'scripts/secure-transfer.js',
    snippet: "wbsExport: 'WorkDaddy'",
    reason: '加密导出信封的 MAGIC 值，属于协议标识，必须保持四产品一致',
  },
  {
    file: 'scripts/secure-transfer.js',
    snippet: "envelope.wbsExport !== 'WorkDaddy'",
    reason: '读取旧导出文件时校验同一个 MAGIC，不能随产品名变化',
  },
  {
    file: 'scripts/windows-process-boundary.js',
    snippet: "'WorkDaddyLauncher.exe'",
    reason: '旧安装包里唯一的原生启动器文件名，回退兼容用的文件标识而非用户文案',
  },
  {
    file: 'scripts/windows-process-boundary.js',
    snippet: 'WorkDaddyProcessError',
    reason: 'PowerShell CIM 记录里注入的错误字段名，属于跨进程数据结构标识',
  },
  {
    file: 'scripts/windows-process-boundary.js',
    snippet: 'ConvertTo-WorkDaddyProcessRecordIfPresent',
    reason: 'PowerShell 辅助函数名，进程记录转换脚本里的固定标识',
  },
  {
    file: 'scripts/win-launcher.js',
    snippet: "'WorkDaddyLauncher.exe'",
    reason: '开发目录/旧包只有旧启动器名的回退路径，属于文件标识',
  },
  {
    file: 'scripts/win-launcher.js',
    snippet: "'X-WorkDaddy-Token'",
    reason: '本地 API 认证头名，daemon 与启动器之间的协议标识',
  },
];

const BRAND = 'WorkDaddy';

// 第二轮门禁（C4 收尾）：宿主官方名同样不能写死。四个 profile 的宿主是 WorkBuddy /
// WorkBuddy AI / CodeBuddy CN / CodeBuddy，CodeDaddy 用户不该被告知去操作 WorkBuddy。
// 宿主名的唯一来源是 PROFILES[id].name（automation.currentClientName / 启动器的 PROFILE.name）。
const HOST_BRAND = 'WorkBuddy';

// win-launcher.js 的进程枚举、注册表探测、路径拼装里全是宿主真实名字，全量扫描会把
// 文件标识误判成文案，所以只扫会直接呈现给用户的调用点（控制台提示、弹窗、气泡、抛错）。
const USER_VISIBLE_LINE = {
  'scripts/win-launcher.js': /console\.(?:log|error)\(|showWindowsMessageBox\(|showWindowsNotification\(|new Error\(/,
};

const HOST_SOURCE_FILES = [
  'scripts/automation.js',
  'scripts/session-copy-error.js',
  'scripts/win-launcher.js',
];

// 宿主名白名单：只放真实路径约定与真实可执行文件名，逐条写明理由，且必须仍然命中。
const HOST_WHITELIST = [
  {
    file: 'scripts/automation.js',
    snippet: '~/WorkBuddy/',
    reason: '宿主客户端真实的默认会话目录（~/WorkBuddy/<时间戳>），是落盘路径而不是称呼；句子里指代客户端的部分已改用 currentClientName()',
  },
  {
    file: 'scripts/win-launcher.js',
    snippet: 'WorkBuddy.exe',
    reason: '宿主真实可执行文件名，「未找到 WorkBuddy.exe」是在指出缺失的具体文件，不能替换成随产品变化的显示名',
  },
];

function readSource(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8').replace(/^\uFEFF/, '');
}

// 注释不面向用户，C4 只约束用户可见文案；先去掉整行注释与行尾注释再扫描，
// 这样「注释里说明 WorkDaddy 与 CodeDaddy 的差异」不会被误判。
function stripComments(source) {
  return source.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return '';
    const index = line.indexOf('//');
    if (index < 0 || line.slice(0, index).includes('://')) return line;
    return line.slice(0, index);
  });
}

function allowedSnippets(file) {
  return WHITELIST.filter((entry) => entry.file === file).map((entry) => entry.snippet);
}

test('四个 profile 的 appName 是产品名唯一来源', () => {
  assert.deepEqual(
    Object.fromEntries(Object.keys(PROFILES).map((id) => [id, PROFILES[id].appName])),
    {
      'workbuddy-cn': 'WorkDaddy',
      'workbuddy-ai': 'WorkDaddy AI',
      'codebuddy-cn': 'CodeDaddy CN',
      'codebuddy-intl': 'CodeDaddy',
    },
  );
});

test('7 个源文件里的 WorkDaddy 只允许出现在白名单条目中', () => {
  const violations = [];
  for (const file of SOURCE_FILES) {
    const lines = stripComments(readSource(file));
    lines.forEach((line, index) => {
      let rest = line;
      for (const snippet of allowedSnippets(file)) rest = rest.split(snippet).join('');
      if (rest.includes(BRAND)) {
        violations.push(`${file}:${index + 1} ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(violations, [], '这些行把产品名写死进了字符串，请改用 PROFILES[id].appName：\n' + violations.join('\n'));
});

test('白名单条目都必须仍然命中，避免白名单腐烂成假放行', () => {
  for (const entry of WHITELIST) {
    const source = stripComments(readSource(entry.file)).join('\n');
    assert.ok(source.includes(entry.snippet), `${entry.file} 已不存在白名单片段「${entry.snippet}」（${entry.reason}），请同步删除该白名单条目`);
  }
});

test('白名单不允许退化成整词放行', () => {
  for (const entry of WHITELIST) {
    assert.notEqual(entry.snippet.trim(), BRAND, `${entry.file} 的白名单不能整体放行 ${BRAND}`);
    assert.ok(entry.reason.trim().length > 0, `${entry.file} 的白名单条目必须写明理由`);
  }
});

test('用户可见文案里不得出现宿主名 WorkBuddy', () => {
  const violations = [];
  for (const file of HOST_SOURCE_FILES) {
    const visible = USER_VISIBLE_LINE[file];
    const snippets = HOST_WHITELIST.filter((entry) => entry.file === file).map((entry) => entry.snippet);
    stripComments(readSource(file)).forEach((line, index) => {
      if (visible && !visible.test(line)) return;
      let rest = line;
      for (const snippet of snippets) rest = rest.split(snippet).join('');
      if (rest.includes(HOST_BRAND)) violations.push(`${file}:${index + 1} ${line.trim()}`);
    });
  }
  assert.deepEqual(violations, [], '这些用户可见文案把宿主名写死成 WorkBuddy，请改用 currentClientName() 或 PROFILE.name：\n' + violations.join('\n'));
});

test('宿主名白名单条目必须仍然命中且不得整词放行', () => {
  for (const entry of HOST_WHITELIST) {
    const source = stripComments(readSource(entry.file)).join('\n');
    assert.ok(source.includes(entry.snippet), `${entry.file} 已不存在宿主名白名单片段「${entry.snippet}」（${entry.reason}），请同步删除该白名单条目`);
    assert.notEqual(entry.snippet.trim(), HOST_BRAND, `${entry.file} 的宿主名白名单不能整体放行 ${HOST_BRAND}`);
    assert.ok(entry.reason.trim().length > 0, `${entry.file} 的宿主名白名单条目必须写明理由`);
  }
});

test('currentClientName 取宿主官方名，与产品名共用同一条解析规则', () => {
  assert.equal(automation.currentClientName('workbuddy-cn'), 'WorkBuddy');
  assert.equal(automation.currentClientName('workbuddy-ai'), 'WorkBuddy AI');
  assert.equal(automation.currentClientName('codebuddy-cn'), 'WorkBuddy Code CN');
  assert.equal(automation.currentClientName('codebuddy-intl'), 'WorkBuddy Code');
  assert.equal(automation.currentClientName('unknown-profile'), PROFILES['workbuddy-cn'].name);
});

test('currentAppName 按显式 profile、环境变量与缺省回退解析', () => {
  assert.equal(automation.currentAppName('codebuddy-intl'), 'CodeDaddy');
  assert.equal(automation.currentAppName('codebuddy-cn'), 'CodeDaddy CN');
  assert.equal(automation.currentAppName('workbuddy-ai'), 'WorkDaddy AI');
  assert.equal(automation.currentAppName('unknown-profile'), PROFILES['workbuddy-cn'].appName);
  // 四个模块共用同一条解析规则，不能各抄一份。
  for (const api of [persona, secureTransfer, boundary]) {
    assert.equal(api.currentAppName('codebuddy-intl'), 'CodeDaddy');
    assert.equal(api.currentAppName('codebuddy-cn'), 'CodeDaddy CN');
    assert.equal(api.currentAppName('unknown-profile'), PROFILES['workbuddy-cn'].appName);
  }
  const previous = process.env.WBSWITCH_PROFILE;
  process.env.WBSWITCH_PROFILE = 'codebuddy-intl';
  try {
    assert.equal(automation.currentAppName(), 'CodeDaddy', '未显式传 profile 时必须按 WBSWITCH_PROFILE 解析');
    assert.equal(persona.currentAppName(), 'CodeDaddy');
  } finally {
    if (previous === undefined) delete process.env.WBSWITCH_PROFILE;
    else process.env.WBSWITCH_PROFILE = previous;
  }
});

test('自动化协议标题与 Agent 桥接说明跟随 profile', () => {
  assert.match(automation.capabilityText('zh', 'codebuddy-intl'), /^CodeDaddy 自动化任务协议 v3/);
  assert.match(automation.capabilityText('en', 'codebuddy-cn'), /^CodeDaddy CN Automation Task Protocol v3/);
  assert.doesNotMatch(automation.capabilityText('zh', 'codebuddy-intl'), /WorkDaddy 自动化任务协议/);
  assert.doesNotMatch(automation.capabilityText('en', 'codebuddy-cn'), /WorkDaddy Automation Task Protocol/);
});

test('加密导出、会话同步与权限提示跟随 profile', () => {
  assert.throws(
    () => secureTransfer.openEncryptedExport(JSON.stringify({ wbsExport: 'not-workdaddy', version: 3 }), 'sessions', 'pw', 'codebuddy-cn'),
    (error) => error.message === '不是有效的 CodeDaddy CN 加密导出文件',
  );
  assert.match(sanitizeSessionCopyError(new Error('SQLITE_ERROR: no such column'), 'codebuddy-intl'), /CodeDaddy 后重新同步/);
  assert.doesNotMatch(sanitizeSessionCopyError(new Error('SQLITE_ERROR: no such column'), 'codebuddy-intl'), /WorkDaddy/);
  assert.throws(
    () => boundary.assertStandardWindowsPrivilege(() => ({ status: 0, stdout: 'true' }), 'codebuddy-cn'),
    (error) => error.message === '拒绝以管理员或 elevated 权限运行 CodeDaddy CN',
  );
});
