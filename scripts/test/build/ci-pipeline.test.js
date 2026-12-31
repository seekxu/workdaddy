'use strict';

// CI 流水线守卫：发布流程里任何一个「少检查一步」都会把坏包发给用户，
// 尤其是旧名别名、运行时文件缺失和挂起的单测。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..', '..');
function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const workflow = read('.github/workflows/release.yml');
const ciWorkflow = read('.github/workflows/ci.yml');
const verifyWorkflow = read('.github/workflows/verify.yml');

test('PR 推送会取消旧运行，master/tag 仍按顺序发布', () => {
  assert.match(
    ciWorkflow,
    /cancel-in-progress: \$\{\{ !startsWith\(github\.ref, 'refs\/heads\/master'\) \}\}/,
    'PR/普通分支必须取消旧 CI 运行，同时不影响 master 发布',
  );
  assert.match(workflow, /cancel-in-progress: false/, '发布工作流必须按顺序执行，不能取消正在进行的发布');
});

test('日常 CI 与发布流水线分离，发布只处理 tag 与页面手动触发', () => {
  assert.match(verifyWorkflow, /on:\n  workflow_call:/, '公共校验必须封装为可复用 workflow');
  assert.match(ciWorkflow, /pull_request:/, '普通 CI 必须处理 PR');
  assert.match(ciWorkflow, /uses: \.\/\.github\/workflows\/verify\.yml/, '普通 CI 必须调用公共校验');
  assert.doesNotMatch(workflow, /^  push:\n    branches:/m, 'master 分支推送不应触发发布工作流');
  assert.match(workflow, /tags:\n      - 'v\*'/, '发布工作流只处理版本 tag 推送');
  assert.match(workflow, /workflow_dispatch:/, '发布工作流必须保留页面手动触发');
  assert.match(
    workflow,
    /FORCE_RELEASE: \$\{\{ \(github\.event_name == 'push' \|\| inputs\.force_release == true \|\| inputs\.force_release == 'true'\) && 'true' \|\| 'false' \}\}/,
    '同一 tag 再次推送必须直接按强制重建处理，覆盖已有 Release',
  );
  assert.doesNotMatch(workflow, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'/, 'master 推送不应进入发布判定');
  assert.doesNotMatch(workflow, /pull_request:/, '发布工作流不应在 PR 上触发');
  assert.doesNotMatch(workflow, /smoke-build:/, 'PR 便携包构建不应留在发布工作流');
  assert.match(workflow, /uses: \.\/\.github\/workflows\/verify\.yml/, '发布前也必须复用公共校验');
});

test('verify 覆盖语法、构建矩阵、PowerShell 与测试超时', () => {
  assert.match(verifyWorkflow, /node --check \$file/, '必须逐个检查 tracked JS 语法');
  assert.match(verifyWorkflow, /node tools\/ci\/check-build-matrix\.js/, '必须校验四产品/24 资产矩阵');
  assert.match(verifyWorkflow, /tools\/ci\/check-powershell\.ps1/, '必须解析发布包内的 .ps1');
  assert.match(verifyWorkflow, /--test-timeout=\d+/, '单测必须带超时，避免挂起吃掉整个 job');
  assert.match(verifyWorkflow, /git ls-files -- '\*\.js'/, '必须基于 tracked 文件检查');
});

test('PR 会跑一次真实便携包构建并校验内容', () => {
  assert.match(ciWorkflow, /smoke-build:[\s\S]*?if: github\.event_name == 'pull_request'/);
  assert.match(ciWorkflow, /WORKDADDY_BUILD_PROFILE: workbuddy-cn/);
  assert.match(ciWorkflow, /Verify portable ZIP contents/);
  // build-win-zip.sh 产出 <包名>-<版本>-win64.zip；Portable 命名要等安装器阶段才有，
  // 冒烟步骤按 Portable 匹配会永远找不到文件。
  assert.match(ciWorkflow, /workdaddy-\*-win64\.zip/, '必须按便携打包脚本的真实产物名查找');
  assert.doesNotMatch(ciWorkflow, /workdaddy-Portable-\*\.zip/);
  assert.match(ciWorkflow, /scripts\/runtime\/node\/node\.exe/, '冒烟包必须包含内置 Node');
  assert.match(ciWorkflow, /scripts\/profile-id\.txt/, '冒烟包必须写入 profile 标记');
});

test('release 作业复用 plan 输出，不重复发布判定', () => {
  const releaseStart = workflow.indexOf('\n  release:\n');
  const smokeStart = workflow.indexOf('\n  smoke-portable:\n');
  assert.ok(releaseStart >= 0 && smokeStart > releaseStart, '必须能定位 release 与 smoke-portable 作业');
  const releaseJob = workflow.slice(releaseStart + 1, smokeStart + 1);
  assert.ok(releaseJob.length > 0, '必须能定位 release 作业');
  assert.match(releaseJob, /needs\.plan\.outputs\.release == 'true'/, '发布作业直接使用 plan 判定');
  assert.doesNotMatch(releaseJob, /Decide whether this push publishes a release/, 'release 作业不应重复发布判定');
  assert.doesNotMatch(releaseJob, /steps\.plan\.outputs/, 'release 作业不应引用自身的重复 plan 输出');
  assert.match(releaseJob, /needs\.plan\.outputs\.version/);
  assert.match(releaseJob, /needs\.plan\.outputs\.tag/);
});

test('Windows 构建拆成独立 job，发布只下载制品并支持仅重建 macOS 复用上次制品', () => {
  const buildWindowsStart = workflow.indexOf('\n  build-windows:\n');
  const retryStart = workflow.indexOf('\n  retry-unacquired-macos:\n');
  const releaseStart = workflow.indexOf('\n  release:\n');
  const smokeStart = workflow.indexOf('\n  smoke-portable:\n');
  assert.ok(buildWindowsStart > 0 && retryStart > buildWindowsStart && releaseStart > retryStart && smokeStart > releaseStart);
  const buildWindows = workflow.slice(buildWindowsStart, retryStart);
  const releaseJob = workflow.slice(releaseStart, smokeStart);
  assert.match(buildWindows, /Build installer and portable ZIP/);
  assert.match(buildWindows, /Verify built packages and portable payloads/);
  assert.match(buildWindows, /Upload Windows packages/);
  assert.doesNotMatch(releaseJob, /Build installer and portable ZIP/, '发布 job 不再编译 Windows');
  assert.doesNotMatch(releaseJob, /Verify built packages and portable payloads/, '发布 job 不再校验 Windows 产物');
  assert.doesNotMatch(releaseJob, /Upload build artifacts/, 'Windows 制品由 build-windows 上传');
  assert.match(releaseJob, /Download Windows packages from previous run/);
  assert.match(releaseJob, /Download Linux packages from previous run/);
  assert.match(releaseJob, /run-id: \$\{\{ inputs\.reuse_run_id \}\}/);
  assert.match(workflow.slice(smokeStart), /Download built packages from previous run/);
  assert.match(workflow, /needs: \[verify, plan, build-linux, build-macos, smoke-linux, build-windows\]/);
});

test('发布前校验 12 个包与 ZIP 运行时文件', () => {
  assert.match(workflow, /Verify built packages and portable payloads/);
  assert.match(workflow, /期望 12 个发布资产/);
  assert.match(workflow, /\*-Runtime-\*\.zip/, '发布流水线必须上传轻量运行时更新包');
  assert.match(workflow, /scripts\/runtime\/node\/node\.exe/, '轻量更新包校验必须禁止包含内置 Node');
  assert.doesNotMatch(workflow, /别名与主包哈希不一致/, '不再发布别名副本，不应保留别名哈希校验');
  assert.match(workflow, /\$zips\.Count -ne 4/, '4 个产品各 1 个便携包');
  // 包内根入口已按 fileBase 改名，发布校验里写死 Start-WorkDaddy.cmd 会让
  // 另外三个产品必然报「缺少文件」。冒烟步骤只构建 workbuddy-cn，写死是对的，
  // 所以这里只检查发布校验这一段。
  const publishZip = workflow.slice(
    workflow.indexOf('便携包必须自带运行时'),
    workflow.indexOf('Generate SHA256SUMS.txt')
  );
  assert.ok(publishZip.length > 0, '发布校验段必须存在');
  assert.doesNotMatch(publishZip, /'Start-WorkDaddy\.cmd'/, '发布校验不能把 WorkDaddy 的根入口名写死');
  assert.match(publishZip, /Start-\$base\.cmd/, '必需清单必须按包名前缀推导');
  assert.match(publishZip, /\$profileMapJson[\s\S]*?BUILD_PRODUCTS/, '产品与 fileBase 的映射必须取自 profiles.js');
  assert.match(publishZip, /的 profile-id 是/, 'profile-id 内容必须与包名对应，防止装错产品');
  assert.match(workflow, /SHA256SUMS\.txt 必须覆盖 24 个三平台发布资产/);
});

test('发布流水线同时构建 Linux 与 macOS 安装包', () => {
  assert.match(workflow, /build-linux:/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /bash tools\/build\/build-linux-deb\.sh/);
  assert.match(workflow, /build-macos:/);
  assert.match(workflow, /runs-on: macos-15-intel/);
  assert.doesNotMatch(workflow, /runs-on: macos-latest/, 'macOS 作业不能继续使用受限的 arm64 macos-latest 池');
  assert.match(workflow, /bash tools\/build\/build-mac-dmg\.sh/);
  assert.match(workflow, /WORKDADDY_BUILD_ARCH: \$\{\{ matrix\.arch \}\}/);
  assert.match(workflow, /release\/linux\/\*\.deb/);
  assert.match(workflow, /release\/macos\/\*\.dmg/);
  assert.match(workflow, /pattern: WorkDaddy-Linux-\*/);
  assert.match(workflow, /pattern: WorkDaddy-macOS/);
  // Linux 不能只校验包内容：必须真实安装并验证会话/自动任务/更新状态接口能起来。
  assert.match(workflow, /smoke-linux:/);
  assert.match(workflow, /for endpoint in sessions automations update-status/);
  assert.match(workflow, /\/api\/\$\{endpoint\}/);
});

test('macOS DMG 创建对 hdiutil Resource busy 抖动做有限重试', () => {
  const mac = read('tools/build/build-mac-dmg.sh');
  assert.match(
    mac,
    /create_rw_dmg\(\) \{[\s\S]*?hdiutil create[^\n]*-ov -format UDRW "\$RW_DMG"/,
    '必须封装 hdiutil create 重试函数',
  );
  assert.match(mac, /grep -qi 'Resource busy' "\$stderr_file"/, '只对 Resource busy 瞬时抖动重试');
  assert.match(mac, /rm -f -- "\$RW_DMG"/, '重试前必须清理失败留下的半成品镜像');
  assert.match(mac, /\[ "\$attempt" -ge 4 \]/, '重试次数必须有上限');
  assert.match(mac, /\ncreate_rw_dmg\n/, '打包入口必须调用重试函数');
  assert.doesNotMatch(mac, /^hdiutil create /m, '不能保留无重试的裸 hdiutil create');
  assert.match(
    mac,
    /detach_rw_dmg\(\) \{[\s\S]*?hdiutil detach "\$DMG_DEVICE"[^\n]*[\s\S]*?Resource busy[\s\S]*?hdiutil detach "\$DMG_DEVICE" -force/,
    '卸载可写 DMG 遇到 Resource busy 必须有有限重试和强制卸载兜底',
  );
  assert.match(mac, /\ndetach_rw_dmg\n/, '打包入口必须调用卸载重试函数');
  assert.doesNotMatch(mac, /^hdiutil detach "\$DMG_DEVICE" >\/dev\/null$/m, '不能保留无重试的裸 hdiutil detach');
});

test('发布后核对 Release 资产数量与名单', () => {
  assert.match(workflow, /Verify published release assets/);
  assert.match(workflow, /应有 26 个资产（24 包 \+ SHA256SUMS \+ update-manifest\.json）/);
  assert.match(workflow, /update-manifest\.json/);
  assert.match(workflow, /出现未登记资产/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/, '发布结果要写进 job summary');
});

test('冒烟结果写入摘要：跳过记为未验证，且仍然不阻塞发布', () => {
  const smoke = workflow.slice(workflow.indexOf('smoke-portable:'));
  assert.ok(smoke.length > 0, '必须保留便携包冒烟任务');
  assert.match(smoke, /needs: \[plan, release\]/);
  // 同一版本已发布时 release 作业整段跳过、不上传任何产物，冒烟只能拿到空目录并
  // 退出 1；这种推送必须整段跳过冒烟，而不是刷成失败。
  assert.match(
    smoke,
    /if: needs\.plan\.outputs\.release == 'true'/,
    '冒烟必须只在本次真的构建并上传了包时运行',
  );
  assert.match(smoke, /Check downloaded portable packages/, '下载后要先确认拿到了便携包');
  assert.match(smoke, /continue-on-error: true/, '冒烟是提示性的既定取舍，不能改成阻塞发布');
  assert.match(smoke, /Summarize portable smoke results/);
  assert.match(smoke, /if: always\(\)/, '冒烟步骤失败时也要写摘要');
  assert.match(smoke, /smoke-results\.json/);
  assert.match(smoke, /'skip-no-renderer' = '未验证/, '没跑面板校验必须标注未验证而不是通过');
  assert.match(smoke, /GITHUB_STEP_SUMMARY/);
});

test('构建缓存覆盖 Node 运行时与 ws，避免每次重下', () => {
  assert.match(workflow, /actions\/cache@v4/);
  assert.match(workflow, /release\/\.cache/);
  assert.match(workflow, /scripts\/node_modules/);
});

test('PowerShell 检查脚本必须是带 BOM 的 UTF-8（Windows PowerShell 5.1 才能读中文）', () => {
  const bytes = fs.readFileSync(path.join(root, 'tools/ci/check-powershell.ps1'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'check-powershell.ps1 必须带 UTF-8 BOM');
  const text = bytes.toString('utf8');
  assert.match(text, /Parser\]::ParseFile/, '必须用 PowerShell 解析器做语法检查');
  assert.match(text, /exit 1/, '存在语法错误时必须以非零码退出');
});

test('pre-push 在有 PowerShell 的机器上提前拦截 .ps1 语法错误', () => {
  const hook = read('.githooks/pre-push');
  assert.match(hook, /command -v powershell/);
  assert.match(hook, /tools\/ci\/check-powershell\.ps1/);
  assert.match(hook, /--test-timeout=\d+/, '本地推送同样要防止测试挂起');
});

test('测试清单门禁：只有会被 glob 执行的 *.test.js 才入库', () => {
  // 两条流水线都按 scripts/test/*.test.js 收集测试，guard 必须也接进这两处，
  // 否则孤岛测试和临时诊断脚本会被悄悄提交。
  assert.match(verifyWorkflow, /node tools\/ci\/check-test-inventory\.js/, 'verify job 必须执行测试清单守卫');
  assert.match(read('.githooks/pre-push'), /node tools\/ci\/check-test-inventory\.js/, 'pre-push 必须执行测试清单守卫');

  const inventory = require('../../../tools/ci/check-test-inventory.js');
  const result = inventory.checkTestInventory();
  assert.deepEqual(result.errors, [], '当前仓库不应存在孤岛测试、问题编号测试或超长测试文件');
  assert.equal(inventory.MAX_TEST_LINES, 400, '单文件测试行数上限固定为 400');
  // 基线数量必须写死：只断言 >0 时，删掉一整个测试文件仍然全绿，
  // 覆盖会静默退化。新增/删除测试文件时同步改这个数字。
  assert.equal(result.count, 159, '测试文件数量偏离基线：删测试会让覆盖悄悄退化，需同步更新基线与本条断言');

  // .gitignore 必须保留白名单与临时脚本前缀，否则规则随一次提交失效。
  const ignore = read('.gitignore');
  for (const rule of inventory.REQUIRED_IGNORE.concat(inventory.REQUIRED_TEMP_PREFIXES)) {
    assert.ok(ignore.split('\n').some((line) => line.trim() === rule), `.gitignore 缺少 ${rule}`);
  }

  // 真正放违规文件，guard 必须报错；用 finally 保证不留在仓库里。
  const stray = path.join(root, 'scripts', 'tmp-inventory-selftest.test.js');
  const issueNamed = path.join(root, 'scripts', 'test', 'issue-999-selftest.test.js');
  const oversized = path.join(root, 'scripts', 'test', 'tmp-oversize-selftest.test.js');
  const crlfOversized = path.join(root, 'scripts', 'test', 'tmp-crlf-selftest.test.js');
  const nested = path.join(root, 'scripts', 'tmp', 'nested-selftest.test.js');
  const fixtureNested = path.join(root, 'scripts', 'test', 'fixtures', 'tmp', 'nested-selftest.test.js');
  const hidden = path.join(root, 'scripts', 'test', '.hidden-selftest.test.js');
  try {
    fs.writeFileSync(stray, "'use strict';\n");
    fs.writeFileSync(issueNamed, "'use strict';\n");
    fs.writeFileSync(oversized, "'use strict';\n" + '// pad\n'.repeat(inventory.MAX_TEST_LINES));
    fs.writeFileSync(crlfOversized, "'use strict;\r".repeat(inventory.MAX_TEST_LINES + 1));
    for (const file of [nested, fixtureNested, hidden]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "'use strict';\n");
    }
    const bad = inventory.checkTestInventory();
    assert.equal(bad.ok, false, '违规测试文件必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('tmp-inventory-selftest.test.js')), '孤立 *.test.js 必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('issue-999-selftest.test.js') && e.includes('问题编号')),
      '按问题编号命名的测试必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('tmp-oversize-selftest.test.js') && e.includes('超过单文件')),
      '超过 400 行的测试必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('tmp-crlf-selftest.test.js') && e.includes('超过单文件')),
      '裸 \\r 超长文件必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('nested-selftest.test.js')), '子目录 tmp 中的测试必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('.hidden-selftest.test.js')), '隐藏测试文件必须被拦下');
  } finally {
    for (const file of [stray, issueNamed, oversized, crlfOversized, nested, fixtureNested, hidden]) fs.rmSync(file, { force: true });
    for (const dir of [path.dirname(nested), path.dirname(fixtureNested)]) {
      try { fs.rmdirSync(dir); } catch (_) {}
    }
  }
});

test('原生启动入口先拉起后台服务再后台启动宿主，保证无客户端环境冒烟可验证', () => {
  const launcher = read('scripts/win-launcher.js');
  const start = launcher.indexOf('async function nativeStartupMain()');
  const end = launcher.indexOf('// ---------- legacy script entry ----------');
  assert.ok(start > 0 && end > start, '必须能定位 nativeStartupMain');
  const body = launcher.slice(start, end);
  const daemonAt = body.indexOf('await ensureDaemonNative(nodeBin)');
  const hostAt = body.indexOf('spawnHostClientInBackground()');
  assert.ok(daemonAt > 0, '原生入口必须调用 ensureDaemonNative');
  assert.ok(hostAt > daemonAt, '必须先启动 daemon 再后台启动宿主（CI 冒烟环境未安装客户端）');
  assert.ok(body.indexOf('openStandaloneWindow(') > hostAt, '最后打开独立应用窗口');
});

test('macOS 单作业固定 Intel runner 并复用运行时缓存，避免 arm64 队列耗尽与最高压缩', () => {
  const macJob = workflow.slice(workflow.indexOf('build-macos:'), workflow.indexOf('smoke-linux:'));
  assert.ok(macJob.length > 0, '必须能定位 build-macos 作业');
  assert.match(macJob, /runs-on: macos-15-intel/, '必须固定 Intel runner 避开容量受限的 arm64 池');
  assert.doesNotMatch(macJob, /matrix:/, 'macOS 必须保持单作业：4 个并行任务会同时抢 4 台稀缺 runner');
  assert.match(macJob, /actions\/cache@v4/, 'macOS 必须缓存 Node 运行时归档');
  assert.match(macJob, /key: macos-runtime-/, 'macOS 缓存键必须与 Windows 缓存隔离');
  assert.match(macJob, /期望 4 个 macOS 安装包/, '单作业应产出四个产品的 dmg');
  assert.match(macJob, /name: WorkDaddy-macOS\n/, '单作业上传制品名必须保持 WorkDaddy-macOS');
  assert.match(workflow, /pattern: WorkDaddy-macOS\n/, '发布作业必须按原名收集 macOS 制品');
  const mac = read('tools/build/build-mac-dmg.sh');
  const level = mac.match(/hdiutil convert [^\n]*-imagekey zlib-level=(\d+)/);
  assert.ok(level, 'DMG 压缩级别必须显式固定');
  assert.ok(Number(level[1]) <= 6, `DMG 压缩级别过高会拖慢构建: zlib-level=${level[1]}`);
  assert.match(
    macJob,
    /stop_smoke\(\) \{[\s\S]*?for _ in \$\(seq 1 20\); do[\s\S]*?kill -9 "\$smoke_pid"/,
    '冒烟停止必须有限等待并强杀，避免 daemon 不退出时卡住任务',
  );
});
