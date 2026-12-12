'use strict';

// CI 流水线守卫：发布流程里任何一个「少检查一步」都会把坏包发给用户，
// 尤其是旧名别名、运行时文件缺失和挂起的单测。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const workflow = read('.github/workflows/release-windows.yml');

test('PR 推送会取消旧运行，master/tag 仍按顺序发布', () => {
  assert.match(
    workflow,
    /cancel-in-progress: \$\{\{ !startsWith\(github\.ref, 'refs\/heads\/master'\) && !startsWith\(github\.ref, 'refs\/tags\/'\) \}\}/,
    'PR/普通分支必须取消旧运行，master 与 tag 必须保留排队',
  );
});

test('verify 覆盖语法、构建矩阵、PowerShell 与测试超时', () => {
  assert.match(workflow, /node --check \$file/, '必须逐个检查 tracked JS 语法');
  assert.match(workflow, /node scripts\/check-build-matrix\.js/, '必须校验四产品/12 资产矩阵');
  assert.match(workflow, /scripts\/check-powershell\.ps1/, '必须解析发布包内的 .ps1');
  assert.match(workflow, /--test-timeout=\d+/, '单测必须带超时，避免挂起吃掉整个 job');
  assert.match(workflow, /git ls-files -- '\*\.js'/, '必须基于 tracked 文件检查');
});

test('PR 会跑一次真实便携包构建并校验内容', () => {
  assert.match(workflow, /smoke-build:[\s\S]*?if: github\.event_name == 'pull_request'/);
  assert.match(workflow, /WORKDADDY_BUILD_PROFILE: workbuddy-cn/);
  assert.match(workflow, /Verify portable ZIP contents/);
  // build-win-zip.sh 产出 <包名>-<版本>-win64.zip；Portable 命名要等安装器阶段才有，
  // 冒烟步骤按 Portable 匹配会永远找不到文件。
  assert.match(workflow, /workdaddy-\*-win64\.zip/, '必须按便携打包脚本的真实产物名查找');
  assert.doesNotMatch(workflow, /workdaddy-Portable-\*\.zip/);
  assert.match(workflow, /scripts\/runtime\/node\/node\.exe/, '冒烟包必须包含内置 Node');
  assert.match(workflow, /scripts\/profile-id\.txt/, '冒烟包必须写入 profile 标记');
});

test('发布前校验 12 个包、别名哈希与 ZIP 运行时文件', () => {
  assert.match(workflow, /Verify built packages and legacy aliases/);
  assert.match(workflow, /期望 12 个发布资产/);
  assert.match(workflow, /旧名别名与主包哈希不一致/);
  assert.match(workflow, /\$zips\.Count -ne 6/, '4 个主包 + 2 个旧名别名 = 6 个便携包');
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
  assert.match(workflow, /SHA256SUMS\.txt 必须覆盖 24 个三平台安装包/);
});

test('发布流水线同时构建 Linux 与 macOS 安装包', () => {
  assert.match(workflow, /build-linux:/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /bash scripts\/build-linux-deb\.sh/);
  assert.match(workflow, /build-macos:/);
  assert.match(workflow, /runs-on: macos-latest/);
  assert.match(workflow, /bash scripts\/build-mac-dmg\.sh/);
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

test('发布后核对 Release 资产数量与名单', () => {
  assert.match(workflow, /Verify published release assets/);
  assert.match(workflow, /应有 25 个资产（24 包 \+ SHA256SUMS）/);
  assert.match(workflow, /出现未登记资产/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/, '发布结果要写进 job summary');
});

test('冒烟结果写入摘要：跳过记为未验证，且仍然不阻塞发布', () => {
  const smoke = workflow.slice(workflow.indexOf('smoke-portable:'));
  assert.ok(smoke.length > 0, '必须保留便携包冒烟任务');
  assert.match(smoke, /needs: release/);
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
  const bytes = fs.readFileSync(path.join(root, 'scripts/check-powershell.ps1'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'check-powershell.ps1 必须带 UTF-8 BOM');
  const text = bytes.toString('utf8');
  assert.match(text, /Parser\]::ParseFile/, '必须用 PowerShell 解析器做语法检查');
  assert.match(text, /exit 1/, '存在语法错误时必须以非零码退出');
});

test('pre-push 在有 PowerShell 的机器上提前拦截 .ps1 语法错误', () => {
  const hook = read('.githooks/pre-push');
  assert.match(hook, /command -v powershell/);
  assert.match(hook, /scripts\/check-powershell\.ps1/);
  assert.match(hook, /--test-timeout=\d+/, '本地推送同样要防止测试挂起');
});

test('测试清单门禁：只有会被 glob 执行的 *.test.js 才入库', () => {
  // 两条流水线都按 scripts/test/*.test.js 收集测试，guard 必须也接进这两处，
  // 否则孤岛测试和临时诊断脚本会被悄悄提交。
  assert.match(workflow, /node scripts\/check-test-inventory\.js/, 'verify job 必须执行测试清单守卫');
  assert.match(read('.githooks/pre-push'), /node scripts\/check-test-inventory\.js/, 'pre-push 必须执行测试清单守卫');

  const inventory = require('../check-test-inventory.js');
  const result = inventory.checkTestInventory();
  assert.deepEqual(result.errors, [], '当前仓库不应存在孤岛测试或临时脚本');
  // 基线数量必须写死：只断言 >0 时，删掉一整个测试文件仍然全绿，
  // 覆盖会静默退化。新增/删除测试文件时同步改这个数字。
  assert.equal(result.count, 67, '测试文件数量偏离基线：删测试会让覆盖悄悄退化，需同步更新基线与本条断言');

  // .gitignore 必须保留白名单与临时脚本前缀，否则规则随一次提交失效。
  const ignore = read('.gitignore');
  for (const rule of inventory.REQUIRED_IGNORE.concat(inventory.REQUIRED_TEMP_PREFIXES)) {
    assert.ok(ignore.split('\n').some((line) => line.trim() === rule), `.gitignore 缺少 ${rule}`);
  }

  // 真正放一个违规文件，guard 必须报错；用 finally 保证不留在仓库里。
  const stray = path.join(root, 'scripts', 'tmp-inventory-selftest.test.js');
  try {
    fs.writeFileSync(stray, "'use strict';\n");
    const bad = inventory.checkTestInventory();
    assert.equal(bad.ok, false, 'scripts/ 下的孤立 *.test.js 必须被拦下');
    assert.ok(bad.errors.some((e) => e.includes('tmp-inventory-selftest.test.js')));
  } finally {
    fs.rmSync(stray, { force: true });
  }
});
