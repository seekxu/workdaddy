'use strict';

// 「模型限制」弹层排版守卫。
//
// 历史缺陷：多账号摘要弹层只有 360px，却把「模型名 / 限制类型 / 预计解封 / 时间」
// 排成四列网格。右列的完整时间（约 200px）会把模型名列压到 0 宽，而模型名是
// nowrap 且没有 overflow:hidden，文字直接画到相邻单元格上，视觉上互相重叠。
//
// 锁定两件事：
//   1. 摘要行必须是「模型名 + 类型 / 标签 + 时间」两行，模型名超长时省略号截断；
//   2. 单账号弹层的五列行同样不能溢出，模型名列必须可截断。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

test('多账号模型限制行必须两行排布，避免长模型名压到时间列', () => {
  const row = cssRule('.wbs-model-rate-limit-summary-row');
  assert.match(row, /display:flex/, '摘要行必须用 flex 布局');
  assert.match(row, /flex-direction:column/, '模型名与解封时间必须分两行');
  assert.doesNotMatch(row, /grid-template-columns/, '不能再回到横向多列网格');
});

test('摘要行的模型名超长必须省略号截断而不是溢出', () => {
  const model = cssRule('.wbs-model-rate-limit-summary-head .wbs-model-rate-limit-model');
  assert.match(model, /min-width:0/, 'flex 子项必须允许收缩');
  assert.match(model, /overflow:hidden/, '溢出必须裁剪');
  assert.match(model, /text-overflow:ellipsis/, '超长模型名必须显示省略号');
  assert.match(model, /white-space:nowrap/, '模型名不能换行撑高卡片');
  assert.match(injectSource, /class="wbs-model-rate-limit-model" title="' \+ escAttr\(name\)/, '截断后要保留完整名称的 title（属性必须转义）');
});

test('单账号弹层的模型名同样不能撑破五列网格', () => {
  const model = cssRule('.wbs-model-rate-limit-detail .wbs-model-rate-limit-model');
  assert.match(model, /overflow:hidden/);
  assert.match(model, /text-overflow:ellipsis/);
});

test('摘要行的 DOM 结构必须是两段容器，不能是四个平铺单元格', () => {
  assert.match(injectSource, /wbs-model-rate-limit-summary-head"><b class="wbs-model-rate-limit-model"/, '模型名与类型要放在同一行的头部容器');
  assert.match(injectSource, /wbs-model-rate-limit-summary-meta"><span class="wbs-model-rate-limit-reset-label"/, '标签与时间要放在同一行的说明容器');
});

// 账号卡片摘要行排版守卫。
//
// 历史缺陷：手机号/有效期单独一行、剩余/今日已使用再单独一行，卡片高 106px，
// 一屏只看得到五个账号。现在四项共用 .wbs-credit-line 一行，卡片只剩
// 「标题 + 摘要 + 进度条」，同样高度能多放将近一半账号。
test('账号卡片四项信息必须共用一行，不能再退回手机号独占一行', () => {
  assert.doesNotMatch(injectSource, /wbs-meta wbs-secondary-row/, '手机/有效期不能再单独占一行');
  assert.doesNotMatch(injectSource, /\.wbs-secondary-row\{/, '旧的第二行容器样式必须一起删掉');
  assert.match(injectSource, /function creditBlockHtml\(credits, segments, account, metaHtml\)/,
    '摘要行由 creditBlockHtml 统一拼装，手机号与有效期作为 metaHtml 插进同一行');
  assert.match(injectSource, /'<div class="wbs-credit-line">' \+ left \+ meta \+ \(right \|\| ''\) \+ '<\/div>'/,
    '摘要行必须是「剩余 + 手机/有效期 + 用量」的顺序');
  const metaCells = injectSource.slice(injectSource.indexOf('function accountMetaCellsHtml'));
  assert.match(metaCells.slice(0, 900), /class="wbs-mi wbs-phone-cell/, '手机号在同一行');
  assert.match(metaCells.slice(0, 900), /class="wbs-mi wbs-token-cell/, '有效期在同一行');
});

test('积分刷新的两条路径都要重新拼出手机号与有效期', () => {
  const calls = injectSource.match(/creditBlockHtml\([^;]*?accountMetaCellsHtml\(account\)\)/g) || [];
  assert.equal(calls.length, 2, 'updateCheckinCells 与 updateCreditCell 都必须带 metaHtml，否则刷新后手机号会消失');
  assert.match(injectSource, /var metaCells = accountMetaCellsHtml\(a\);/, '首次渲染同样走同一个生成函数');
});

test('账号卡片行高必须压到「标题 22px + 摘要 17px + 进度条 5px」', () => {
  const card = cssRule('.wbs-card');
  assert.match(card, /padding:8px 12px/, '卡片内边距必须收紧');
  const row1 = cssRule('.wbs-row1');
  assert.match(row1, /margin-bottom:4px/, '标题与摘要之间只留 4px');
  assert.match(row1, /min-height:22px/, '标题行不能回到 26px');
  const line = cssRule('.wbs-credit-line');
  assert.match(line, /display:flex/);
  assert.match(line, /justify-content:flex-start/, '剩余与手机号都贴左，手机号不能再均分到行中央');
  assert.match(line, /margin-bottom:5px/, '摘要与进度条之间只留 5px');
  const phoneCell = cssRule('.wbs-phone-cell');
  assert.match(phoneCell, /margin-right:auto/, '手机号紧跟「剩余」，由右侧自动外边距把有效期与用量推到行尾');
  const mi = cssRule('.wbs-mi');
  assert.match(mi, /line-height:1\.35/, '摘要行行高必须收紧，否则压缩的字节会被行高吃掉');
});

// 账号标题：备注优先，没有备注时显示手机号。
// 历史缺陷：标题只认 WorkBuddy 昵称——没备注时既不看手机号，备注保存后标题也不刷新，
// 用户点开「账号备注」写完却什么都没变。
test('账号标题必须「备注优先、没有备注显示手机号」', () => {
  const start = injectSource.indexOf('function accountDisplayName');
  assert.notEqual(start, -1, '账号标题必须由 accountDisplayName 统一产出');
  const fn = injectSource.slice(start, start + 1200);
  assert.match(fn, /var note = String\(account\.note \|\| ''\)\.trim\(\);/, '标题要读账号备注');
  assert.match(fn, /var label = note \|\| phone/, '备注优先，其次手机号');
  assert.match(fn, /looksOfficiallyMasked\(nickname\)/, '官方脱敏昵称不能顶到标题上');
  assert.match(injectSource, /nameEl\.textContent = accountDisplayName\(updated, state\.mask\)/,
    '保存备注后标题要立即跟着变');
});

// 账号设置弹窗里的标识必须和账号卡片同口径。
// 历史缺陷：固定顺序列表写的是 nickname || '未命名'，官方脱敏昵称（178****2089）
// 也照抄；个性化来源下拉更糟——接口只回 uid 与脱敏昵称，accountDisplayName 丢掉
// 脱敏昵称后回落到 uid，弹窗里直接出现一串 UUID，用户无法与卡片上的手机号对应。
test('账号设置弹窗不得显示原始 uid 或「未命名」', () => {
  assert.ok(injectSource.includes('function personaSourceLabel'), '个性化来源标识要有统一函数');
  assert.match(injectSource, /personaSourceLabel\(source\)/, '来源下拉必须走统一标识函数');
  assert.doesNotMatch(injectSource, /var name = a\.nickname \|\| '未命名';/, '固定顺序列表不能只认昵称');
  const start = injectSource.indexOf('function personaSourceLabel');
  const fn = injectSource.slice(start, start + 900);
  assert.match(fn, /state\.accounts\[i\]/, '要用本地账号补全手机号与备注');
  assert.match(fn, /String\(label\) === String\(source\.uid/, '取不到名字时至少要挡住 uid');
});

test('面板高度可拖动并把结果落盘，重开沿用同一高度', () => {
  assert.match(injectSource, /<div class="wbs-panel">',\s*\n\s*'<div class="wbs-panel-resize" role="separator" aria-orientation="horizontal" aria-label="调整面板高度" tabindex="0"><\/div>',/,
    '抓手必须是面板的第一个子节点，否则会被 header 盖住');
  const rule = cssRule('.wbs-panel-resize');
  assert.match(rule, /cursor:ns-resize/, '抓手要给出可上下拖的光标');
  assert.match(rule, /touch-action:none/, '触屏拖动时不能被页面滚动手势抢走');
  // 贴底停靠：指针往上就是变高，方向反了会变成「往上拖反而缩」。
  assert.match(injectSource, /applyPanelHeight\(startHeight \+ drag\.y - event\.clientY, false\)/,
    '高度要按指针位移反向计算');
  assert.match(injectSource, /var PANEL_HEIGHT_KEY = 'wbs-panel-height-v1'/);
  assert.match(injectSource, /localStorage\.setItem\(PANEL_HEIGHT_KEY, String\(next\)\)/, '松手后要落盘');
  assert.match(injectSource, /function readPanelHeight\(\)[\s\S]{0,200}clampPanelHeight\(raw\)/,
    '读回落盘值时也要按当前视口夹紧');
  // 上限必须和 CSS 的 max-height 同口径，否则拖到顶会顶穿视口。
  assert.match(injectSource, /Math\.round\(window\.innerHeight - 110\)/);
  assert.match(injectSource, /handle\.addEventListener\('dblclick'[\s\S]{0,200}PANEL_HEIGHT_DEFAULT, true\)/,
    '双击要能回到默认高度');
  assert.match(injectSource, /handle\.addEventListener\('keydown'[\s\S]{0,240}ArrowUp/,
    '键盘也要能调高度');
});

// 面板拉高后，body 必须吃掉多出来的空间：写死以 650 为基准的高度、或按视口给 body
// 封顶，都会让内容停在原来的小框里、面板底部留一大片空白（账号页之外的页尤其明显）。
test('面板拉高后各页内容跟着长，底部不留空白', () => {
  const body = cssRule('.wbs-body');
  assert.match(body, /flex:1 1 0%/, 'body 要用 0 基准吃满剩余空间，跟着内容多少伸缩就会切 tab 高度乱跳');
  assert.match(body, /min-height:0/, 'flex 子项必须能收缩，否则长内容顶穿面板');
  assert.doesNotMatch(body, /height:calc\(/, '不能写死以 650 为基准的高度');
  assert.match(cssRule('.wbs-head'), /flex:0 0 auto/, '头部不参与伸缩，变矮时只压内容区');
  assert.match(cssRule('.wbs-tabs'), /flex:0 0 auto/, '标签栏不参与伸缩，否则会被挤到十几像素高');
  assert.ok(!injectSource.includes('.wbs-body{max-height:calc(min(78vh'),
    '不能再按视口给 body 封顶，否则面板再高也只有这么点内容区');
  assert.ok(injectSource.includes("'.wbs-body{max-height:none}'"), 'body 高度只由面板决定');
  assert.ok(injectSource.includes('.wbs-body:has(>[data-pane="account"].active){max-height:none;overflow:hidden}'),
    '账号页要把滚动交给内部列表，不能出两条滚动条');
  const pane = cssRule('.wbs-pane.active');
  assert.match(pane, /flex-direction:column/, '页面内部要能纵向排布');
  assert.match(pane, /height:100%/, '页面要填满 body，否则内容只占上半截');
  assert.match(pane, /min-height:0/, '页面也要能收缩，窄面板时交给内部滚动');
  assert.ok(!injectSource.includes("panel.style.height = '650px'"),
    '禁止再按主题页把高度锁成 650，那会覆盖用户拖出来的高度');
  assert.ok(!injectSource.includes('lockPanelHeight'),
    '锁高度函数已删除，切 tab 不能改用户拖的高度');
});

test('面板打开时顶栏拖动区必须变可点，点面板上方空白也能收起', () => {
  // Windows 上 -webkit-app-region:drag 的区域一按下就被窗口拖动接管，鼠标事件根本
  // 到不了 DOM：点面板正上方那片空白（窗口拖动条 + 顶部工具栏）既不关面板也没反应，
  // 只有左侧非 drag 区域能关。打开面板时把这几块临时切成 no-drag 才能收到这次点击。
  assert.match(injectSource, /document\.documentElement\.setAttribute\('data-wbs-panel-open', '1'\)/,
    '打开面板要给 html 打标记');
  assert.match(injectSource, /document\.documentElement\.removeAttribute\('data-wbs-panel-open'\)/,
    '关闭面板必须清掉标记，否则顶栏再也拖不动窗口');
  const dragRule = injectSource.match(/html\[data-wbs-panel-open="1"\][^']*\{[^}]*\}/);
  assert.ok(dragRule, '必须有一条面板打开期间顶栏 no-drag 的规则');
  assert.match(dragRule[0], /#workbuddy-menubar-container/, '要覆盖窗口拖动条');
  assert.match(dragRule[0], /\.workbuddy-topbar/, '要覆盖顶部工具栏');
  assert.match(dragRule[0], /\.part\.titlebar/, 'CodeDaddy 的 IDE 标题栏同样要覆盖');
  assert.match(dragRule[0], /-webkit-app-region:no-drag!important/, '必须真的把拖动关掉');
  // 关闭逻辑挂在 document 捕获阶段，宿主的 stopPropagation 抢不走这次按下。
  assert.match(injectSource, /listen\(document, 'pointerdown', closePanelOnOutsidePointerDown, true\)/,
    '点面板外关闭要走 document 捕获阶段');
});

// 悬浮机器人、面板与「停止运行」按钮都必须退出宿主的窗口拖拽区。
// 历史缺陷（issue #44）：WorkBuddy 新版本把聊天区域整体标成 -webkit-app-region:drag，
// 处在这片区域里的元素按下会被窗口拖动接管，鼠标事件根本到不了 DOM——机器人图标
// 看起来还在，但怎么点都没反应。同一次修复已经给输入工具条的「上下文」入口加过
// no-drag（986bee2），浮层这几个顶层容器同样要显式声明。
test('悬浮机器人、面板与停止按钮必须退出宿主窗口拖拽区', () => {
  ['.wbs-root', '.wbs-fab', '.wbs-panel'].forEach((selector) => {
    const rule = cssRule(selector);
    assert.match(rule, /-webkit-app-region:no-drag/, `${selector} 必须声明 -webkit-app-region:no-drag，否则点击会被窗口拖动吞掉`);
    assert.match(rule, /app-region:no-drag/, `${selector} 需要标准属性兜底`);
  });
  // 停止按钮有多条同前缀规则（含机器人配色），按「定位 + no-drag」定位到主规则。
  assert.match(injectSource, /\.wbs-automation-stop\{position:fixed;z-index:2147483647;-webkit-app-region:no-drag;app-region:no-drag;/,
    '.wbs-automation-stop 必须声明 no-drag，否则停止按钮在拖拽区里点不动');
});
