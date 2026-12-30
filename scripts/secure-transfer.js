'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');
const { PROFILES, currentAppName } = require('./profiles.js');

// 产品显示名的唯一来源是 PROFILES[id].appName。加密导出的报文标识（wbsExport、
// exportType 前缀）必须保持不变，只有提示语跟随产品名。
// 优先级：显式 profileId → WBSWITCH_PROFILE → workbuddy-cn（未知 profile 回退缺省产品）。
const MAX_PASSWORD_LENGTH = 1024;
const EXPORT_KDF = 'aes-256-gcm+scrypt';
const EXPORT_VERSION = 3;
const EXPORT_COMPRESSION = 'gzip';
// 不设密码的导出：内容仍走同一套 AES-GCM 认证（防止半截或篡改），只是密钥来自
// 公开常量，任何拿到文件的人都能解开。语义是「没有密码保护」而不是「明文」：
// 信封上写 protected:false，导入端据此自动识别，不必让用户猜密码或空着提交。
// 兼容旧版（v2 JSON）也能带这个标记，旧客户端本身不认它，所以旧版导出仍要求密码。
const PUBLIC_EXPORT_PASSWORD = 'workdaddy:public-export:v1';

function requiredPassword(value) {
  const password = typeof value === 'string' ? value : '';
  if (!password.trim()) throw new Error('密码不能为空');
  if (password.length > MAX_PASSWORD_LENGTH) throw new Error('密码不能超过 1024 个字符');
  return password;
}

function exportSecretKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32);
}

// 密钥只在这里决定：无密码包固定用公开口令，有密码包必须给出口令。
function exportSecretKeyFor(password, salt, passwordless) {
  return passwordless
    ? exportSecretKey(PUBLIC_EXPORT_PASSWORD, salt)
    : exportSecretKey(requiredPassword(password), salt);
}

function encryptBinary(plain, password, options) {
  const passwordless = !!(options && options.passwordless);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', exportSecretKeyFor(password, salt, passwordless), iv);
  const input = Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8');
  const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  return {
    data: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'),
    salt: salt.toString('base64'),
  };
}

function decryptBinary(data, password, saltBase64, options) {
  const passwordless = !!(options && options.passwordless);
  const packed = Buffer.from(String(data || ''), 'base64');
  if (packed.length <= 28) throw new Error('导出数据不完整或已损坏');
  const salt = Buffer.from(String(saltBase64 || ''), 'base64');
  if (salt.length !== 16) throw new Error('导出文件缺少有效的加密 salt');
  // 口令校验放在 try 外：空密码要报「密码不能为空」，不能被下面的解密失败
  // 统一改写成「密码错误」，否则用户分不清是没填还是填错。
  const secretKey = exportSecretKeyFor(password, salt, passwordless);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]);
  } catch (_) {
    throw new Error(passwordless ? '导出文件已损坏' : '密码错误或导出文件已损坏');
  }
}

// v2 exports remain readable through the text helpers; new exports use the
// binary helper so compression happens before encryption and is authenticated.
function encryptExport(plain, password, options) {
  return encryptBinary(plain, password, options);
}

function decryptExport(data, password, saltBase64, options) {
  return decryptBinary(data, password, saltBase64, options).toString('utf8');
}

function normalizeExportKind(kind) {
  const value = String(kind || '').trim();
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(value)) throw new Error('无效的导出类型');
  return value;
}

// 只有会话归档允许无密码：公开口令派生密钥的 protected:false 信封可被任意构造，
// 若账号/快捷短语也按这个标记免密解密，等于绕过了密码必填约定。
const PASSWORDLESS_EXPORT_KINDS = new Set(['sessions']);

function passwordlessAllowedForKind(kind) {
  return PASSWORDLESS_EXPORT_KINDS.has(normalizeExportKind(kind));
}

function createEncryptedExport(kind, payload, password, createdAt, options) {
  const normalizedKind = normalizeExportKind(kind);
  if (!payload || typeof payload !== 'object' || payload.exportType !== 'WorkDaddy-' + normalizedKind) {
    throw new Error('导出数据类型不匹配');
  }
  const passwordless = !!(options && options.passwordless);
  if (passwordless && !passwordlessAllowedForKind(normalizedKind)) {
    throw new Error('该类型导出不允许无密码');
  }
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const encrypted = encryptBinary(compressed, password, { passwordless });
  return JSON.stringify({
    wbsExport: 'WorkDaddy',
    version: EXPORT_VERSION,
    exportType: normalizedKind,
    createdAt: createdAt || new Date().toISOString(),
    kdf: EXPORT_KDF,
    compression: EXPORT_COMPRESSION,
    // 新版客户端读这个标记就能自动解开无密码包；旧客户端只当未知字段忽略。
    protected: !passwordless,
    salt: encrypted.salt,
    data: encrypted.data,
  });
}

// 旧版客户端只认 v2 信封：明文 JSON 直接加密，不做 gzip。导出给旧版用的
// 兼容备份必须走这里，否则旧版会因为「版本不认识」或解压失败拒收。
// 旧客户端不认 protected 标记，永不接受无密码导出。
function createLegacyEncryptedExport(kind, payload, password, createdAt, options) {
  const normalizedKind = normalizeExportKind(kind);
  if (!payload || typeof payload !== 'object' || payload.exportType !== 'WorkDaddy-' + normalizedKind) {
    throw new Error('导出数据类型不匹配');
  }
  if (options && options.passwordless) throw new Error('旧版兼容导出不允许无密码');
  const passwordless = false;
  const encrypted = encryptExport(JSON.stringify(payload), password, { passwordless });
  return JSON.stringify({
    wbsExport: 'WorkDaddy',
    version: 2,
    exportType: normalizedKind,
    createdAt: createdAt || new Date().toISOString(),
    protected: !passwordless,
    salt: encrypted.salt,
    data: encrypted.data,
  });
}

function openEncryptedExport(content, expectedKind, password, profileId, options) {
  const normalizedKind = normalizeExportKind(expectedKind);
  let envelope;
  try { envelope = JSON.parse(String(content || '')); }
  catch (_) { throw new Error('文件不是有效的导出 JSON'); }
  if (!envelope || envelope.wbsExport !== 'WorkDaddy' || ![2, EXPORT_VERSION].includes(Number(envelope.version))) {
    throw new Error('不是有效的 ' + currentAppName(profileId) + ' 加密导出文件');
  }
  if (envelope.exportType && envelope.exportType !== normalizedKind) throw new Error('导出文件类型不匹配');
  // protected:false 的包在导出时就用公开口令派生密钥：这里自动改用同一口令，
  // 导入不必再问用户密码；protected 缺省（老文件）仍按用户输入的密码解。
  // 仅会话导入允许免密（且可被调用方显式关闭）；账号、快捷短语等必须给密码。
  if (envelope.protected === false) {
    if (!passwordlessAllowedForKind(normalizedKind)) {
      throw new Error('该类型导出文件需要密码 不支持无密码导入');
    }
    if (options && options.allowPasswordless === false) {
      throw new Error('该导出文件需要密码 不能无密码导入');
    }
  }
  const passwordless = envelope.protected === false;
  let payload;
  try {
    const plaintext = Number(envelope.version) === EXPORT_VERSION
      ? zlib.gunzipSync(decryptBinary(envelope.data, password, envelope.salt, { passwordless })).toString('utf8')
      : decryptExport(envelope.data, password, envelope.salt, { passwordless });
    payload = JSON.parse(plaintext);
  }
  catch (error) {
    if (/密码|损坏|salt/.test(String(error && error.message))) throw error;
    throw new Error('导出数据无法解析或已损坏');
  }
  if (!payload || payload.exportType !== 'WorkDaddy-' + normalizedKind) throw new Error('导出文件类型不匹配');
  return payload;
}

function remapSessionArchivePath(relativePath, oldId, newId) {
  const relative = String(relativePath || '');
  const sourceId = String(oldId || '');
  const targetId = String(newId || '');
  if (!relative || !sourceId || !targetId || relative.includes('\\') || relative.startsWith('/') || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('无效的会话归档路径');
  }
  const escaped = sourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mappings = [
    [new RegExp('^projects/([^/]+)/' + escaped + '\\.jsonl$'), (match) => `projects/${match[1]}/${targetId}.jsonl`],
    [new RegExp('^projects/([^/]+)/' + escaped + '/(.+)$'), (match) => `projects/${match[1]}/${targetId}/${match[2]}`],
    [new RegExp('^(workspace/sessions|tasks|file-history|codebuddy-file-tree)/' + escaped + '/(.+)$'), (match) => `${match[1]}/${targetId}/${match[2]}`],
    [new RegExp('^artifact-index/' + escaped + '\\.json$'), () => `artifact-index/${targetId}.json`],
  ];
  for (const [pattern, build] of mappings) {
    const match = pattern.exec(relative);
    if (match) return build(match);
  }
  throw new Error('会话归档包含不受支持的文件路径');
}

function resolveArchiveTarget(root, relativePath) {
  const base = path.resolve(String(root || ''));
  const target = path.resolve(base, String(relativePath || ''));
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('会话归档文件超出 WorkBuddy 数据目录');
  }
  return target;
}

module.exports = {
  EXPORT_VERSION,
  EXPORT_COMPRESSION,
  MAX_PASSWORD_LENGTH,
  PUBLIC_EXPORT_PASSWORD,
  createEncryptedExport,
  createLegacyEncryptedExport,
  currentAppName,
  decryptExport,
  encryptExport,
  openEncryptedExport,
  remapSessionArchivePath,
  requiredPassword,
  resolveArchiveTarget,
};
