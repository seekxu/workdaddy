'use strict';

// 自动更新纯函数模块：版本比较、Release 资产选择、SHA256SUMS 解析、
// 哈希校验与下载地址白名单。不依赖 daemon 状态，便于单元测试。
// 包名以 profiles.js 为唯一来源：新增或改名时只需要改一处，避免 daemon /
// 更新服务 / 构建脚本各自维护一份映射而漂移。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PACKAGE_NAMES, packageNameFor, assetPrefixFor } = require('./profiles.js');

// 发布资产前缀白名单（大小写不敏感、整段匹配）：
//   - 现行统一命名：assetPrefix（WorkDaddy-CN / WorkDaddy-AI / CodeDaddy-CN / CodeDaddy-AI）
//   - 5.2.0.16 之前的历史命名：旧资产前缀（WorkDaddy / WorkDaddy-AI / CodeDaddy-CN /
//     CodeDaddy）与 5.2.0.7–5.2.0.15 的小写包名（workdaddy / workdaddyai / codedaddycn /
//     codedaddy，含 WorkDaddyAI / CodeDaddyCN 大小写变体）。
// 新客户端因此既能更新到统一命名的新版本，也能选中历史 Release 里的旧名资产；
// 发布端只产出一套统一命名的文件，不再生成别名副本。
const HISTORICAL_RELEASE_PREFIXES = {
  'workbuddy-cn': ['WorkDaddy'],
  'workbuddy-ai': ['workdaddyai'],
  'codebuddy-cn': ['codedaddycn'],
  'codebuddy-intl': ['CodeDaddy'],
};

function releaseAssetPrefixesFor(profileId) {
  const id = String(profileId || '').trim();
  const assetPrefix = assetPrefixFor(id);
  if (!assetPrefix) return [];
  const prefixes = [];
  const push = (prefix) => {
    const value = String(prefix || '');
    if (value && !prefixes.some((item) => item.toLowerCase() === value.toLowerCase())) prefixes.push(value);
  };
  push(assetPrefix);
  for (const extra of HISTORICAL_RELEASE_PREFIXES[id] || []) push(extra);
  return prefixes;
}

// Linux 安装包命名与 Windows/macOS 不同：<资产前缀>_<版本>_<架构>.deb。
// 必须按产品精确匹配，避免 WorkDaddy-CN 抢到 WorkDaddy-AI 的包；历史 Release 的
// 旧前缀（WorkDaddy / WorkDaddyAI / CodeDaddyCN / CodeDaddy）继续识别。
const LINUX_DEB_PREFIXES = {
  'workbuddy-cn': ['WorkDaddy-CN', 'WorkDaddy'],
  'workbuddy-ai': ['WorkDaddy-AI', 'WorkDaddyAI'],
  'codebuddy-cn': ['CodeDaddy-CN', 'CodeDaddyCN'],
  'codebuddy-intl': ['CodeDaddy-AI', 'CodeDaddy'],
};

function linuxDebPrefixesFor(profileId) {
  return (LINUX_DEB_PREFIXES[String(profileId || '').trim()] || []).slice();
}

// Node 的 process.arch（x64/arm64）与 Debian 架构名（amd64/arm64）映射。
function linuxDebArch(arch) {
  const value = String(arch == null ? '' : arch).trim().toLowerCase();
  if (value === 'arm64' || value === 'aarch64') return 'arm64';
  if (value === 'x64' || value === 'amd64' || value === 'x86_64') return 'amd64';
  return '';
}

const ALLOWED_ASSET_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'cnb.cool',
]);
const ALLOWED_ASSET_HOST_SUFFIXES = [
  '.githubusercontent.com',
  '.cnb.cool',
];

function isAllowedAssetHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return ALLOWED_ASSET_HOSTS.has(host) ||
    ALLOWED_ASSET_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function versionParts(version) {
  return String(version == null ? '' : version)
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((part) => {
      const value = parseInt(part, 10);
      return Number.isFinite(value) ? value : 0;
    });
}

// x.y.z / x.y.z.w 比较；忽略前导 v 与预发布后缀，返回 -1 / 0 / 1。
function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(3, left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function releaseVersion(release) {
  const raw = String((release && (release.tag_name || release.name)) || '').trim();
  const match = raw.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return match ? match[1] : raw.replace(/^v/i, '');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 按 profile 选择 Release 资产：
//   安装版 *-Setup-<version>.exe；便携版 *-Portable-<version>.zip。
function selectReleaseAsset(release, options) {
  const opts = options || {};
  const packageName = packageNameFor(opts.profileId);
  if (!packageName) return null;
  const version = releaseVersion(release);
  if (!version || !Array.isArray(release && release.assets)) return null;
  // 轻量运行时包只允许由 update-manifest.json 显式提供（带 SHA-256），不做文件名猜测。
  if (opts.runtime === true) return null;
  if (opts.deb === true) {
    const arch = linuxDebArch(opts.arch);
    if (!arch) return null;
    const prefixes = linuxDebPrefixesFor(opts.profileId);
    if (!prefixes.length) return null;
    const pattern = new RegExp(
      '^(?:' + prefixes.map(escapeRegExp).join('|') + ')_' +
      escapeRegExp(version) + '_' + escapeRegExp(arch) + '\\.deb$',
      'i'
    );
    return release.assets.find((asset) =>
      asset && typeof asset.name === 'string' &&
      typeof asset.browser_download_url === 'string' &&
      pattern.test(asset.name)
    ) || null;
  }
  const isDmg = opts.dmg === true;
  const suffix = isDmg ? '' : (opts.portable ? 'Portable' : 'Setup');
  const ext = isDmg ? 'dmg' : (opts.portable ? 'zip' : 'exe');
  const prefixes = releaseAssetPrefixesFor(opts.profileId);
  if (!prefixes.length) return null;
  const pattern = new RegExp(
    '^(?:' + prefixes.map(escapeRegExp).join('|') + ')-' +
    (isDmg ? '' : suffix + '-') + escapeRegExp(version) + '\\.' + ext + '$',
    'i'
  );
  return release.assets.find((asset) =>
    asset && typeof asset.name === 'string' &&
    typeof asset.browser_download_url === 'string' &&
    pattern.test(asset.name)
  ) || null;
}

// ---------------------------------------------------------------------------
// 发布清单（update-manifest.json）优先的资产解析
//
// 客户端不再只靠「按产品名写死的正则」找更新包：每个 Release 带一份固定文件名
// 的清单，按 profile / 平台 / 打包方式直接给出资产名与 SHA-256。产品改名或
// 调整资产命名规则时只需发布端更新清单，已支持清单的客户端无需改代码；历史
// Release 没有清单时回退到 selectReleaseAsset 的前缀白名单。
// ---------------------------------------------------------------------------
const UPDATE_MANIFEST_ASSET = 'update-manifest.json';
const UPDATE_MANIFEST_SCHEMA = 1;
const MANIFEST_PLATFORM_SLOTS = {
  windows: ['setup', 'portable', 'runtime'],
  linux: ['amd64', 'arm64'],
  macos: ['dmg'],
};

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeProtectedPath(rel) {
  const value = String(rel == null ? '' : rel).replace(/\\/g, '/');
  if (!value || value.startsWith('/') || /^[a-z]:/i.test(value)) return false;
  if (/[^\x20-\x7e]/.test(value)) return false;
  return value.split('/').every((part) =>
    part && part !== '.' && part !== '..' && !part.endsWith('.') && !part.endsWith(' ') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)
  );
}

// 解析 Runtime 保护文件指纹：files 是安装目录相对路径 -> SHA-256，iconSha256 单独按内容比对。
function parseRuntimeProtected(input) {
  if (!isPlainObject(input) || Number(input.schema) !== 1) return null;
  if (!isPlainObject(input.files)) return null;
  const files = {};
  for (const rel of Object.keys(input.files).sort()) {
    if (!isSafeProtectedPath(rel)) return null;
    const sha256 = normalizeExpectedHex(input.files[rel]);
    if (!sha256) return null;
    files[rel] = sha256;
  }
  if (!Object.keys(files).length) return null;
  const iconSha256 = input.iconSha256 == null ? '' : normalizeExpectedHex(input.iconSha256) || '';
  if (input.iconSha256 != null && !iconSha256) return null;
  return { schema: 1, files, ...(iconSha256 ? { iconSha256 } : {}) };
}

// 解析并校验发布清单。任何字段不合法（资产名带路径、摘要不是 64 位十六进制、
// 版本号无效、schema 不认识）都按无清单处理，调用方回退旧的前缀匹配。
function parseUpdateManifest(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (_) { return null; }
  }
  if (!isPlainObject(raw)) return null;
  if (Number(raw.schema) !== UPDATE_MANIFEST_SCHEMA) return null;
  const version = String(raw.version == null ? '' : raw.version).trim();
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) return null;
  if (!isPlainObject(raw.products)) return null;
  const products = {};
  for (const productId of Object.keys(raw.products)) {
    const platforms = raw.products[productId];
    if (!isPlainObject(platforms)) return null;
    const cleanPlatforms = {};
    for (const platform of Object.keys(MANIFEST_PLATFORM_SLOTS)) {
      if (platforms[platform] === undefined) continue;
      const slots = platforms[platform];
      if (!isPlainObject(slots)) return null;
      const cleanSlots = {};
      for (const slot of MANIFEST_PLATFORM_SLOTS[platform]) {
        if (slots[slot] === undefined) continue;
        const entry = slots[slot];
        if (!isPlainObject(entry)) return null;
        const asset = String(entry.asset == null ? '' : entry.asset).trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(asset) || asset.includes('..') || asset === UPDATE_MANIFEST_ASSET) return null;
        const sha256 = normalizeExpectedHex(entry.sha256);
        if (!sha256) return null;
        const size = Number(entry.size);
        cleanSlots[slot] = { asset, size: Number.isFinite(size) && size >= 0 ? Math.floor(size) : 0, sha256 };
      }
      if (platform === 'windows' && slots.runtimeProtected !== undefined) {
        const guard = parseRuntimeProtected(slots.runtimeProtected);
        // 保护清单损坏只禁用轻量更新（客户端回退完整包），不拒绝整份发布清单。
        if (guard) cleanSlots.runtimeProtected = guard;
      }
      if (Object.keys(cleanSlots).some((key) => key !== 'runtimeProtected')) cleanPlatforms[platform] = cleanSlots;
    }
    if (Object.keys(cleanPlatforms).length) products[productId] = cleanPlatforms;
  }
  if (!Object.keys(products).length) return null;
  return { schema: UPDATE_MANIFEST_SCHEMA, version, products };
}

// 按客户端自身 profile 与平台/打包方式从清单里取对应条目。
function selectManifestEntry(manifest, options) {
  if (!manifest || !isPlainObject(manifest.products)) return null;
  const opts = options || {};
  const profileId = String(opts.profileId || '').trim();
  if (!profileId) return null;
  const product = manifest.products[profileId];
  if (!isPlainObject(product)) return null;
  let platform;
  let slot;
  if (opts.runtime === true) {
    platform = 'windows';
    slot = 'runtime';
  } else if (opts.deb === true) {
    platform = 'linux';
    slot = linuxDebArch(opts.arch);
  } else if (opts.dmg === true) {
    platform = 'macos';
    slot = 'dmg';
  } else {
    platform = 'windows';
    slot = opts.portable ? 'portable' : 'setup';
  }
  if (!slot) return null;
  const entry = product[platform] && product[platform][slot];
  if (!isPlainObject(entry) || !entry.asset || !entry.sha256) return null;
  const result = { asset: entry.asset, size: Number(entry.size) || 0, sha256: entry.sha256 };
  if (opts.runtime === true) {
    const guard = product.windows && product.windows.runtimeProtected;
    if (guard) result.runtimeProtected = guard;
  }
  return result;
}

// 优先按发布清单解析安装包；清单缺失、版本不匹配或无效时回退旧的前缀白名单。
// 清单存在且版本匹配时以清单为准：清单里没有当前产品/平台条目，表示该源没有
// 提供对应安装包（例如镜像漏传某平台资产），不再按文件名猜测。
function resolveReleaseAsset(release, options) {
  const opts = options || {};
  const manifest = opts.manifest || null;
  if (manifest && manifest.version === releaseVersion(release)) {
    const entry = selectManifestEntry(manifest, opts);
    if (!entry) return null;
    const assets = Array.isArray(release && release.assets) ? release.assets : [];
    const asset = assets.find((item) =>
      item && item.name === entry.asset &&
      typeof item.browser_download_url === 'string'
    ) || null;
    if (!asset) return null;
    return {
      asset,
      size: entry.size || Number(asset.size) || 0,
      sha256: entry.sha256,
      fromManifest: true,
      ...(entry.runtimeProtected ? { runtimeProtected: entry.runtimeProtected } : {}),
    };
  }
  const asset = selectReleaseAsset(release, opts);
  if (!asset) return null;
  return { asset, size: Number(asset.size) || 0, sha256: null, fromManifest: false };
}

// 解析 SHA256SUMS.txt（`<hash>  <filename>`，兼容 sha256sum 的 `*` 前缀与 CRLF）。
function parseChecksums(text) {
  const map = {};
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const match = line.match(/^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/);
    if (!match) continue;
    const name = match[2].trim();
    if (!name || name === '__proto__') continue;
    map[name] = match[1].toLowerCase();
  }
  return map;
}

function normalizeExpectedHex(expectedHex) {
  const text = String(expectedHex == null ? '' : expectedHex).trim().replace(/^sha256:/i, '');
  return /^[a-fA-F0-9]{64}$/.test(text) ? text.toLowerCase() : null;
}

// 校验本地安装目录是否与目标版本 Runtime 保护文件指纹一致。
// 轻量包不携带启动器/内置 Node/更新脚本/图标；只要其中任一文件与目标版本不一致，
// 就不能用轻量包（否则会出现版本号升级了但启动器/更新脚本还是旧版）。
function verifyRuntimeProtected(appDir, guard) {
  const parsed = parseRuntimeProtected(guard);
  if (!parsed) return false;
  const root = path.resolve(String(appDir || ''));
  if (!root) return false;
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  for (const rel of Object.keys(parsed.files)) {
    const target = path.resolve(root, rel);
    if (!target.startsWith(rootPrefix)) return false;
    if (!verifySha256(target, parsed.files[rel])) return false;
  }
  if (parsed.iconSha256) {
    const scriptsDir = path.join(root, 'scripts');
    let icons = [];
    try {
      icons = fs.readdirSync(scriptsDir).filter((name) => /\.ico$/i.test(name));
    } catch (_) {
      return false;
    }
    if (!icons.length || !icons.some((name) => verifySha256(path.join(scriptsDir, name), parsed.iconSha256))) {
      return false;
    }
  }
  return true;
}

// 校验 Buffer / Uint8Array / 文件路径的 SHA-256 是否与 expectedHex 一致。
// 文件路径走分块读取：安装包上限 500MB，整文件 readFileSync 会让常驻 daemon
// 在更新瞬间吃掉几百 MB 堆内存。
function verifySha256(bufferOrPath, expectedHex) {
  const expected = normalizeExpectedHex(expectedHex);
  if (!expected) return false;
  if (typeof bufferOrPath === 'string' && fs.existsSync(bufferOrPath)) {
    let fd;
    try {
      const hash = crypto.createHash('sha256');
      fd = fs.openSync(bufferOrPath, 'r');
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let read = 0;
      while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, read));
      }
      return hash.digest('hex') === expected;
    } catch (_) {
      return false;
    } finally {
      if (typeof fd === 'number') { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
  let content;
  try {
    if (Buffer.isBuffer(bufferOrPath)) {
      content = bufferOrPath;
    } else if (bufferOrPath instanceof Uint8Array) {
      content = Buffer.from(bufferOrPath.buffer, bufferOrPath.byteOffset, bufferOrPath.byteLength);
    } else if (typeof bufferOrPath === 'string') {
      content = Buffer.from(bufferOrPath);
    } else {
      return false;
    }
  } catch (_) {
    return false;
  }
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  return digest === expected;
}

// 仅允许 GitHub / CNB 官方下载链路的 https 地址。
function validateAssetUrl(url) {
  try {
    const parsed = new URL(String(url == null ? '' : url));
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    // Release 资产会重定向到 GitHub/CNB 控制的 CDN；只接受官方子域，
    // 避免放行任意第三方域名。
    return isAllowedAssetHost(parsed.hostname);
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Windows 系统证书链通道（PowerShell HttpWebRequest）脚本与结果解析。
// 纯函数集中在这里，便于在不联网的情况下直接做脚本行为测试与退出码单测。
// ---------------------------------------------------------------------------

function quotePowerShell(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'";
}

// 与 validateAssetUrl 共用同一份主机白名单来源，避免 JS 与 PowerShell 两套规则漂移。
function powerShellHostAllowedCondition(variable) {
  const v = String(variable || '$nextHost');
  const parts = [];
  for (const host of ALLOWED_ASSET_HOSTS) parts.push(`${v} -eq '${host}'`);
  for (const suffix of ALLOWED_ASSET_HOST_SUFFIXES) parts.push(`${v}.EndsWith('${suffix}')`);
  return '(' + parts.join(' -or ') + ')';
}

// HttpWebRequest 在 AllowAutoRedirect=$false 时，Windows PowerShell 5.1 的 GetResponse()
// 对 302 不抛异常而是直接返回 302 响应（GitHub 响应体 0 字节、CNB 是跳转 HTML）。
// 因此必须把「正常返回」和 catch 里的 WebException.Response 都收进同一个 $resp，
// 在统一出口判断 3xx/200/206/416，绝不把 3xx 响应体当安装包写入磁盘。
// 退出码约定：
//   0 = 完整下载；3 = 416 且本地字节数与服务端一致（交哈希裁决）；
//   4 = HTTP 错误或传输中断/截断（保留 .part 续传）；5 = 重定向策略拒绝；
//   6 = 超过 maxBytes（删残卷）；7 = 续传位置/大小不符（删残卷重下）；8 = 空响应（删残卷）。
function buildPowerShellDownloadScript(options) {
  const opts = options || {};
  const existing = Math.max(0, Math.floor(Number(opts.existing) || 0));
  const maxBytes = Math.max(1, Math.floor(Number(opts.maxBytes) || 500 * 1024 * 1024));
  const hostCondition = powerShellHostAllowedCondition('$nextHost');
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    `$dest = ${quotePowerShell(opts.dest)}`,
    `$existing = ${existing}`,
    `$maxBytes = ${maxBytes}`,
    `$url = ${quotePowerShell(opts.url)}`,
    '$maxHops = 6',
    '$hops = 0',
    'while ($true) {',
    '  $resp = $null',
    '  $req = [Net.HttpWebRequest]::Create($url)',
    "  $req.Method = 'GET'",
    `  $req.UserAgent = ${quotePowerShell(opts.userAgent || 'WorkDaddy')}`,
    "  $req.Accept = 'application/octet-stream'",
    '  $req.Timeout = 30000',
    '  $req.ReadWriteTimeout = 90000',
    '  $req.AllowAutoRedirect = $false',
    '  if ($existing -gt 0) { $req.AddRange($existing) }',
    '  try { $resp = $req.GetResponse() } catch {',
    '    $r = $_.Exception.Response',
    '    if (-not $r -and $_.Exception.InnerException) { $r = $_.Exception.InnerException.Response }',
    '    if (-not $r) { [Console]::Error.WriteLine($_.Exception.Message); exit 4 }',
    '    $resp = $r',
    '  }',
    '  $code = [int]$resp.StatusCode',
    '  if ($code -ge 300 -and $code -lt 400) {',
    "    $loc = [string]$resp.Headers['Location']",
    '    try { $resp.Close() } catch {}',
    "    if ($code -eq 300 -or $code -eq 304 -or [string]::IsNullOrWhiteSpace($loc)) { [Console]::Error.WriteLine('重定向响应缺少有效 Location code=' + $code); exit 5 }",
    '    $hops = $hops + 1',
    "    if ($hops -gt $maxHops) { [Console]::Error.WriteLine('重定向次数超过上限'); exit 5 }",
    '    $next = $null',
    '    try { if ([Uri]::IsWellFormedUriString($loc, [UriKind]::Absolute)) { $next = [Uri]$loc } else { $next = [Uri]::new([Uri]$url, $loc) } } catch { [Console]::Error.WriteLine(\'重定向地址无效\'); exit 5 }',
    "    if ($next.Scheme -ne 'https') { [Console]::Error.WriteLine('重定向协议被拒绝'); exit 5 }",
    "    if (-not [string]::IsNullOrEmpty($next.UserInfo)) { [Console]::Error.WriteLine('重定向地址包含凭据'); exit 5 }",
    "    if ($next.Port -ne 443) { [Console]::Error.WriteLine('重定向端口被拒绝'); exit 5 }",
    '    $nextHost = $next.Host.ToLowerInvariant()',
    `    if (-not ${hostCondition}) { [Console]::Error.WriteLine('重定向目标不在白名单: ' + $nextHost); exit 5 }`,
    '    $url = $next.AbsoluteUri',
    '    continue',
    '  }',
    '  if ($code -eq 416) {',
    "    $cr416 = [string]$resp.Headers['Content-Range']",
    '    try { $resp.Close() } catch {}',
    '    $total416 = -1',
    "    if ($cr416 -match '(\\d+)\\s*$') { $total416 = [long]$Matches[1] }",
    "    [Console]::Out.WriteLine('__FINALURL__' + $url)",
    "    if ($existing -le 0) { [Console]::Error.WriteLine('HTTP 416 且本地无可续传文件'); exit 4 }",
    '    if ($total416 -ge 0 -and $total416 -ne $existing) { exit 7 }',
    "    [Console]::Out.WriteLine('__RESULT__' + $existing + '|' + $existing + '|' + $existing)",
    '    exit 3',
    '  }',
    '  if ($code -ne 200 -and $code -ne 206) {',
    '    try { $resp.Close() } catch {}',
    "    [Console]::Error.WriteLine('下载返回 HTTP ' + $code)",
    '    exit 4',
    '  }',
    '  break',
    '}',
    '$statusCode = [int]$resp.StatusCode',
    '$contentLength = [long]$resp.ContentLength',
    "$crHeader = [string]$resp.Headers['Content-Range']",
    '$totalFromRange = -1',
    '$rangeStart = -1',
    "if ($crHeader -match 'bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)') { $rangeStart = [long]$Matches[1]; if ($Matches[3] -ne '*') { $totalFromRange = [long]$Matches[3] } }",
    '$startAt = 0',
    '$mode = [IO.FileMode]::Create',
    'if ($statusCode -eq 206) {',
    '  if ($existing -gt 0) {',
    "    if ($rangeStart -ne $existing) { try { $resp.Close() } catch {}; [Console]::Error.WriteLine('续传位置不匹配 本地 ' + $existing); [Console]::Out.WriteLine('__FINALURL__' + $url); exit 7 }",
    '    $startAt = $existing',
    '    $mode = [IO.FileMode]::Append',
    '  } elseif ($rangeStart -gt 0) {',
    "    try { $resp.Close() } catch {}",
    "    [Console]::Error.WriteLine('首次下载返回非零起点 206')",
    "    [Console]::Out.WriteLine('__FINALURL__' + $url)",
    '    exit 7',
    '  }',
    '}',
    '$expectedLen = -1',
    'if ($contentLength -ge 0) { $expectedLen = $contentLength } elseif ($totalFromRange -ge $startAt) { $expectedLen = $totalFromRange - $startAt }',
    '$totalLen = 0',
    'if ($totalFromRange -gt 0) { $totalLen = $totalFromRange } elseif ($expectedLen -ge 0) { $totalLen = $startAt + $expectedLen }',
    '$fs = $null',
    '$src = $null',
    '$errCode = 0',
    "$errMsg = ''",
    '$written = $startAt',
    'try {',
    '  $fs = [IO.File]::Open($dest, $mode, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)',
    '  $src = $resp.GetResponseStream()',
    '  $buf = New-Object byte[] 262144',
    '  while (($n = $src.Read($buf, 0, $buf.Length)) -gt 0) {',
    "    if ($written + $n -gt $maxBytes) { $errCode = 6; $errMsg = '更新包超过大小限制'; break }",
    '    $fs.Write($buf, 0, $n)',
    '    $written += $n',
    '  }',
    '  try { $fs.Flush() } catch {}',
    "  if ($errCode -eq 0 -and $expectedLen -ge 0 -and $written -lt ($startAt + $expectedLen)) { $errCode = 4; $errMsg = '下载不完整 已接收 ' + $written + ' 字节' }",
    "  if ($errCode -eq 0 -and $written -le 0) { $errCode = 8; $errMsg = '下载文件为空' }",
    '} catch {',
    '  if ($errCode -eq 0) { $errCode = 4; $errMsg = $_.Exception.Message }',
    '} finally {',
    '  if ($src) { try { $src.Close() } catch {} }',
    '  if ($fs) { try { $fs.Close() } catch {} }',
    '  if ($resp) { try { $resp.Close() } catch {} }',
    '}',
    "[Console]::Out.WriteLine('__FINALURL__' + $url)",
    "[Console]::Out.WriteLine('__RESULT__' + $startAt + '|' + $written + '|' + $totalLen)",
    'if ($errCode -ne 0) { [Console]::Error.WriteLine($errMsg) }',
    'exit $errCode',
  ].join('\n');
}

// 解释 downloadUrlToFilePowerShell 子进程退出结果。
// 关键：只有完整下载（0 或合法的 416=3）才算 ok；中途断流即使多写了字节也返回
// ok:false 且 deleteFile:false，由上层按断点续传重试，绝不把半截文件送进校验后假装成功。
function interpretPowerShellDownloadResult(input) {
  const info = input || {};
  const code = Number(info.code);
  const size = Math.max(0, Number(info.size) || 0);
  const maxBytes = Number(info.maxBytes) || 500 * 1024 * 1024;
  const stdout = String(info.stdout || '');
  const detail = String(info.stderr || '').trim().slice(0, 300);
  const finalUrl = (/__FINALURL__(\S+)/.exec(stdout) || [])[1] || '';
  if (finalUrl && !validateAssetUrl(finalUrl)) {
    return { ok: false, deleteFile: true, fatal: true, error: '下载重定向的最终地址不在允许的白名单: ' + finalUrl };
  }
  if (code === 6 || size > maxBytes) {
    return { ok: false, deleteFile: true, error: '更新包超过大小限制' };
  }
  if (code === 7) {
    return { ok: false, deleteFile: true, error: detail || '续传位置不匹配 已丢弃重下' };
  }
  if (code === 8 || (code === 0 && size <= 0)) {
    return { ok: false, deleteFile: true, error: '下载文件为空' };
  }
  if (code === 0 || code === 3) {
    const match = /__RESULT__(\d+)\|(\d+)\|(\d+)/.exec(stdout);
    const startAt = match ? Number(match[1]) : 0;
    const totalLen = match ? Number(match[3]) : 0;
    return {
      ok: true,
      size,
      totalBytes: totalLen > 0 ? totalLen : size,
      resumed: code === 3 || startAt > 0,
      finalUrl: finalUrl || null,
    };
  }
  const base = '系统证书链下载失败 code=' + code + (detail ? ' ' + detail : '');
  return { ok: false, deleteFile: false, error: size > 0 ? base + ' 已保留部分字节可续传' : base };
}

// 元数据请求（Releases API）走系统证书链：与 httpsGet 一样返回 { status, body, headers }，
// 非 2xx 和 3xx 都不在 PowerShell 层吞掉（这样 404 冷却不失效、302 交给 JS 白名单逐跳跟）。
// 正文用原始字节 Base64 回传，彻底避开 Windows 控制台编码与换行转换。
function buildPowerShellGetScript(options) {
  const opts = options || {};
  const timeoutMs = Math.max(5000, Math.floor(Number(opts.timeoutMs) || 10000));
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    `$url = ${quotePowerShell(opts.url)}`,
    '  $req = [Net.HttpWebRequest]::Create($url)',
    "  $req.Method = 'GET'",
    `  $req.UserAgent = ${quotePowerShell(opts.userAgent || 'WorkDaddy')}`,
    "  $req.Accept = 'application/vnd.github+json'",
    `  $req.Timeout = ${timeoutMs}`,
    `  $req.ReadWriteTimeout = ${timeoutMs}`,
    '  $req.AllowAutoRedirect = $false',
    '  $resp = $null',
    '  $src = $null',
    '  $ms = $null',
    '  try {',
    '    try { $resp = $req.GetResponse() } catch {',
    '      $r = $_.Exception.Response',
    '      if (-not $r -and $_.Exception.InnerException) { $r = $_.Exception.InnerException.Response }',
    '      if (-not $r) { [Console]::Error.WriteLine($_.Exception.Message); exit 4 }',
    '      $resp = $r',
    '    }',
    '    $code = [int]$resp.StatusCode',
    "    $loc = [string]$resp.Headers['Location']",
    '    $ms = New-Object IO.MemoryStream',
    '    $src = $resp.GetResponseStream()',
    '    $buf = New-Object byte[] 65536',
    '    $readTotal = 0',
    '    $tooBig = $false',
    '    while (($n = $src.Read($buf, 0, $buf.Length)) -gt 0) {',
    '      $readTotal += $n',
    "      if ($readTotal -gt 16777216) { $tooBig = $true; break }",
    '      $ms.Write($buf, 0, $n)',
    '    }',
    "    if ($tooBig) { [Console]::Error.WriteLine('响应体过大'); exit 6 }",
    '    $b64 = [Convert]::ToBase64String($ms.ToArray())',
    '    [Console]::Out.Write(\'__STATUS__\' + $code + "`n")',
    '    if (-not [string]::IsNullOrEmpty($loc)) { [Console]::Out.Write(\'__LOCATION__\' + $loc + "`n") }',
    "    [Console]::Out.Write('__BODY__' + $b64)",
    '    exit 0',
    '  } finally {',
    '    if ($src) { try { $src.Close() } catch {} }',
    '    if ($ms) { try { $ms.Close() } catch {} }',
    '    if ($resp) { try { $resp.Close() } catch {} }',
    '  }',
  ].join('\n');
}

function parsePowerShellGetOutput(code, stdout, stderr) {
  if (Number(code) !== 0) {
    return { error: new Error('系统证书链请求失败: ' + String(stderr || '').trim().slice(0, 200)) };
  }
  let status = 0;
  let location = '';
  let bodyB64 = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (line.startsWith('__STATUS__')) status = Number(line.slice('__STATUS__'.length));
    else if (line.startsWith('__LOCATION__')) location = line.slice('__LOCATION__'.length);
    else if (line.startsWith('__BODY__')) bodyB64 = line.slice('__BODY__'.length);
  }
  if (!Number.isFinite(status) || status <= 0 || bodyB64 === null) {
    return { error: new Error('系统证书链响应格式无效') };
  }
  return {
    status,
    body: Buffer.from(bodyB64, 'base64').toString('utf8'),
    headers: location ? { location } : {},
  };
}

// Windows 更新尝试的统一契约。daemon、面板与独立更新脚本都以此为准：
// 前端不再使用 180 秒、后台不再使用 240 秒，安装器也不再独立写死 600 秒。
const UPDATE_STAGES = Object.freeze({
  PRECHECK: 'precheck',
  STOP: 'stop',
  BACKUP: 'backup',
  INSTALL: 'install',
  EXTRACT: 'extract',
  COPY: 'copy',
  RESTART: 'restart',
  VERIFY: 'verify',
  ROLLBACK: 'rollback',
  DONE: 'done',
});

const UPDATE_STAGE_TIMEOUT_MS = Object.freeze({
  [UPDATE_STAGES.PRECHECK]: 30000,
  [UPDATE_STAGES.STOP]: 60000,
  [UPDATE_STAGES.BACKUP]: 300000,
  [UPDATE_STAGES.INSTALL]: 600000,
  [UPDATE_STAGES.EXTRACT]: 180000,
  [UPDATE_STAGES.COPY]: 300000,
  [UPDATE_STAGES.RESTART]: 60000,
  [UPDATE_STAGES.VERIFY]: 60000,
  [UPDATE_STAGES.ROLLBACK]: 180000,
  [UPDATE_STAGES.DONE]: 0,
});

// 总截止时间必须覆盖各阶段预算之和；阶段截止时间取“阶段预算”和“总截止时间”的较早者。
const UPDATE_ATTEMPT_TIMEOUT_MS = 30 * 60 * 1000;

// null 表示进度未知。安装/复制等耗时操作没有可信总量，不能伪造百分比。
const UPDATE_STAGE_PROGRESS = Object.freeze({
  [UPDATE_STAGES.PRECHECK]: null,
  [UPDATE_STAGES.STOP]: null,
  [UPDATE_STAGES.BACKUP]: null,
  [UPDATE_STAGES.INSTALL]: null,
  [UPDATE_STAGES.EXTRACT]: null,
  [UPDATE_STAGES.COPY]: null,
  [UPDATE_STAGES.RESTART]: null,
  [UPDATE_STAGES.VERIFY]: null,
  [UPDATE_STAGES.ROLLBACK]: null,
  [UPDATE_STAGES.DONE]: 100,
});

const UPDATE_FAILURE_POLICY = Object.freeze({
  'no-receipt': Object.freeze({ retryable: false, manualRequired: true }),
  timeout: Object.freeze({ retryable: true, manualRequired: false }),
  'directory-busy': Object.freeze({ retryable: true, manualRequired: false }),
  'spawn-error': Object.freeze({ retryable: true, manualRequired: false }),
  'install-failed': Object.freeze({ retryable: true, manualRequired: false }),
  'rollback-failed': Object.freeze({ retryable: false, manualRequired: true }),
  'permission-denied': Object.freeze({ retryable: false, manualRequired: true }),
  'integrity-error': Object.freeze({ retryable: false, manualRequired: true }),
  unknown: Object.freeze({ retryable: false, manualRequired: true }),
});

const UPDATE_ATTEMPT_RECEIPT_PREFIX = 'ATTEMPT ';

function updateTimestampMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const time = value.getTime();
    if (Number.isFinite(time)) return time;
  }
  if (typeof value === 'string' && value.trim()) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return fallback;
}

function updateIsoTimestamp(value) {
  return new Date(value).toISOString();
}

function createUpdateAttempt(options) {
  const opts = options || {};
  const now = updateTimestampMs(opts.now, Date.now());
  const timeoutMs = Math.max(0, updateTimestampMs(opts.timeoutMs, UPDATE_ATTEMPT_TIMEOUT_MS));
  const deadlineMs = updateTimestampMs(opts.deadlineAt, now + timeoutMs);
  return {
    attemptId: String(opts.attemptId || ''),
    status: 'installing',
    stage: UPDATE_STAGES.PRECHECK,
    stageStartedAt: updateIsoTimestamp(now),
    stageDeadlineAt: updateIsoTimestamp(Math.min(deadlineMs, now + UPDATE_STAGE_TIMEOUT_MS.precheck)),
    deadlineAt: updateIsoTimestamp(deadlineMs),
    pid: Number(opts.pid) || null,
    error: null,
    errorCode: null,
    retryable: true,
    manualRequired: false,
    progressKnown: false,
    progress: null,
  };
}

function transitionUpdateAttempt(attempt, stage, options) {
  const current = attempt || {};
  if (!Object.prototype.hasOwnProperty.call(UPDATE_STAGE_TIMEOUT_MS, stage)) {
    throw new Error('未知更新阶段: ' + stage);
  }
  const opts = options || {};
  const now = updateTimestampMs(opts.now, Date.now());
  const deadlineMs = updateTimestampMs(current.deadlineAt, now + UPDATE_ATTEMPT_TIMEOUT_MS);
  const configuredTimeout = updateTimestampMs(opts.timeoutMs, UPDATE_STAGE_TIMEOUT_MS[stage]);
  const timeoutMs = Math.max(0, configuredTimeout);
  // 回滚发生在正常截止时间之后也要执行；其它阶段仍受总截止时间约束。
  const stageDeadlineMs = stage === UPDATE_STAGES.ROLLBACK
    ? now + timeoutMs
    : Math.min(deadlineMs, now + timeoutMs);
  const progress = UPDATE_STAGE_PROGRESS[stage];
  return {
    ...current,
    status: stage === UPDATE_STAGES.DONE ? 'done' : 'installing',
    stage,
    stageStartedAt: updateIsoTimestamp(updateTimestampMs(opts.stageStartedAt, now)),
    stageDeadlineAt: updateIsoTimestamp(stageDeadlineMs),
    deadlineAt: updateIsoTimestamp(deadlineMs),
    error: null,
    errorCode: null,
    retryable: stage !== UPDATE_STAGES.DONE,
    manualRequired: false,
    progressKnown: typeof progress === 'number',
    progress,
  };
}

function classifyUpdateFailure(errorCode, options) {
  const opts = options || {};
  const code = String(errorCode || 'unknown');
  if (opts.rollbackSucceeded === false) return { ...UPDATE_FAILURE_POLICY['rollback-failed'] };
  return { ...(UPDATE_FAILURE_POLICY[code] || UPDATE_FAILURE_POLICY.unknown) };
}

function failUpdateAttempt(attempt, error, options) {
  const current = attempt || createUpdateAttempt();
  const opts = options || {};
  const now = updateTimestampMs(opts.now, Date.now());
  const errorCode = opts.rollbackSucceeded === false ? 'rollback-failed' : String(opts.errorCode || 'unknown');
  const policy = classifyUpdateFailure(errorCode, opts);
  return {
    ...current,
    status: 'error',
    stage: opts.stage || current.stage || UPDATE_STAGES.PRECHECK,
    stageStartedAt: current.stageStartedAt || updateIsoTimestamp(now),
    stageDeadlineAt: current.stageDeadlineAt || current.deadlineAt || updateIsoTimestamp(now),
    deadlineAt: current.deadlineAt || updateIsoTimestamp(now),
    finishedAt: updateIsoTimestamp(now),
    error: String((error && error.message) || error || '未知更新错误'),
    errorCode,
    retryable: policy.retryable,
    manualRequired: policy.manualRequired,
    progressKnown: false,
    progress: null,
  };
}

function getUpdateAttemptTiming(attempt, now) {
  const current = attempt || {};
  const nowMs = updateTimestampMs(now, Date.now());
  const startedMs = updateTimestampMs(current.stageStartedAt, nowMs);
  const deadlineMs = updateTimestampMs(current.deadlineAt, null);
  const stageDeadlineMs = updateTimestampMs(current.stageDeadlineAt, deadlineMs);
  return {
    waitedMs: Math.max(0, nowMs - startedMs),
    remainingMs: deadlineMs == null ? null : Math.max(0, deadlineMs - nowMs),
    expired: deadlineMs != null && nowMs >= deadlineMs,
    stageRemainingMs: stageDeadlineMs == null ? null : Math.max(0, stageDeadlineMs - nowMs),
    stageExpired: stageDeadlineMs != null && nowMs >= stageDeadlineMs,
  };
}

function getUpdateAttemptProgress(attempt) {
  const stage = attempt && attempt.stage;
  const percent = Object.prototype.hasOwnProperty.call(UPDATE_STAGE_PROGRESS, stage)
    ? UPDATE_STAGE_PROGRESS[stage]
    : null;
  return {
    percent,
    known: typeof percent === 'number',
    indeterminate: typeof percent !== 'number',
  };
}

function isUpdateAttemptActive(attempt, now) {
  if (!attempt || attempt.status !== 'installing') return false;
  const timing = getUpdateAttemptTiming(attempt, now);
  return attempt.stage === UPDATE_STAGES.ROLLBACK ? !timing.stageExpired : !timing.expired;
}

function parseUpdateAttemptReceipts(text, attemptId) {
  const expected = String(attemptId || '');
  let latest = null;
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const index = line.indexOf(UPDATE_ATTEMPT_RECEIPT_PREFIX);
    if (index < 0) continue;
    try {
      const receipt = JSON.parse(line.slice(index + UPDATE_ATTEMPT_RECEIPT_PREFIX.length).trim());
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) continue;
      if (expected && receipt.attemptId !== expected) continue;
      latest = receipt;
    } catch (_) {}
  }
  return latest;
}

module.exports = {
  PACKAGE_NAMES,
  LINUX_DEB_PREFIXES,
  linuxDebPrefixesFor,
  releaseAssetPrefixesFor,
  linuxDebArch,
  UPDATE_STAGES,
  UPDATE_STAGE_TIMEOUT_MS,
  UPDATE_ATTEMPT_TIMEOUT_MS,
  UPDATE_STAGE_PROGRESS,
  UPDATE_FAILURE_POLICY,
  UPDATE_ATTEMPT_RECEIPT_PREFIX,
  compareVersions,
  releaseVersion,
  selectReleaseAsset,
  UPDATE_MANIFEST_ASSET,
  UPDATE_MANIFEST_SCHEMA,
  parseUpdateManifest,
  parseRuntimeProtected,
  selectManifestEntry,
  resolveReleaseAsset,
  parseChecksums,
  verifyRuntimeProtected,
  verifySha256,
  validateAssetUrl,
  isAllowedAssetHost,
  quotePowerShell,
  buildPowerShellDownloadScript,
  interpretPowerShellDownloadResult,
  buildPowerShellGetScript,
  parsePowerShellGetOutput,
  createUpdateAttempt,
  transitionUpdateAttempt,
  classifyUpdateFailure,
  failUpdateAttempt,
  getUpdateAttemptTiming,
  getUpdateAttemptProgress,
  isUpdateAttemptActive,
  parseUpdateAttemptReceipts,
};
