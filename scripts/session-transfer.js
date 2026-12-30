'use strict';

// v4 session archives: authenticated header + AES-GCM(gzip(framed records/files)).
// Only small metadata is buffered. Attachment bytes never become a JS string.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { requiredPassword, remapSessionArchivePath, createLegacyEncryptedExport, PUBLIC_EXPORT_PASSWORD } = require('./secure-transfer');
// 两个 magic 同一套头结构与密文格式，只有派生密钥的口令不同：WDS4 用用户密码，
// WDSU 用公开口令（导出时没设密码）。读端按 magic 选口令，导入不必再问密码。
const MAGIC = Buffer.from('WDS4\r\n\x1a\n');
const PUBLIC_MAGIC = Buffer.from('WDSU\r\n\x1a\n');
const HEADER_SIZE = 52;
const MAX_METADATA = 1024 * 1024;
// 手动导出/导入上限 1GB；自动同步保持 100MB（daemon.js AUTO_COPY_MAX_BYTES）。
const ONE_GB = 1024 * 1024 * 1024;
const MAX_FILES = 100000;
const MAX_SESSION_EXPORT_BYTES = ONE_GB;
// 二进制上传没有 content-length 时只能按累计字节限流；与 daemon 的会话导入
// 1GB 上限保持一致，chunked 请求也必须在此中止。
const MAX_SESSION_UPLOAD_BYTES = ONE_GB;
// 上传体积是压缩后的 1GB；gzip 解压比可以很高，恶意归档能在解压阶段
// 写满磁盘。按实际写出的字节设上限 1GB，超过即中止。
const MAX_DECOMPRESSED_BYTES = ONE_GB;
// 解压前只做安全闸：连归档体积的下限都放不下时先报磁盘不足，
// 而不是写到一半才 ENOSPC 留下半成品。
const IMPORT_SPACE_FLOOR_BYTES = 64 * 1024 * 1024;

// 归档里哪些路径属于「会话正文」。不含附件导出只写这些文件，
// 工作区附件目录、任务/文件历史/文件树索引一律不进包。
function isSessionRecordArchivePath(relative, codeBuddy) {
  const value = String(relative || '');
  if (!value || value.includes('\\')) return false;
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  if (codeBuddy) {
    // 新版正文是 projects/<工作区>/<id>.jsonl；旧版仍在 workspace/sessions 下。
    if (parts.length === 3 && parts[0] === 'projects' && /\.jsonl$/.test(parts[2])) return true;
    return parts[0] === 'workspace' && parts[1] === 'sessions' && parts.length >= 4 && /\.json$/.test(parts[parts.length - 1]);
  }
  // WorkBuddy 正文是 projects/<工作区>/<id>.jsonl
  return parts.length === 3 && parts[0] === 'projects' && /\.jsonl$/.test(parts[2]);
}

function sessionUploadTooLargeError(maxBytes) {
  const size = Number(maxBytes) >= 1024 * 1024 * 1024 ? '1 GB' : Math.round(Number(maxBytes) / 1048576) + 'MB';
  const error = new Error('会话归档超过 ' + size + ' 上限');
  error.code = 'SESSION_ARCHIVE_TOO_LARGE';
  error.statusCode = 413;
  return error;
}

async function* boundedUploadChunks(stream, maxBytes) {
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) throw sessionUploadTooLargeError(maxBytes);
    yield chunk;
  }
}

function frame(value) {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > MAX_METADATA) throw new Error('会话归档元数据过大');
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}

// Exact reads and bounded copies over a single iterator, including HTTP uploads.
class ChunkReader {
  constructor(stream) { this.iterator = stream[Symbol.asyncIterator](); this.chunk = Buffer.alloc(0); this.offset = 0; this.frameBytes = 0; }
  async available() {
    while (this.offset === this.chunk.length) {
      const next = await this.iterator.next();
      if (next.done) return false;
      this.chunk = Buffer.from(next.value); this.offset = 0;
    }
    return true;
  }
  async *take(size) {
    while (size > 0) {
      if (!await this.available()) throw new Error('会话归档不完整或已损坏');
      const length = Math.min(size, this.chunk.length - this.offset);
      const data = this.chunk.subarray(this.offset, this.offset + length);
      this.offset += length; size -= length;
      yield data;
    }
  }
  async read(size) {
    const parts = [];
    for await (const part of this.take(size)) parts.push(part);
    return Buffer.concat(parts, size);
  }
  async metadata() {
    const size = (await this.read(4)).readUInt32BE();
    if (!size || size > MAX_METADATA) throw new Error('会话归档元数据无效');
    this.frameBytes += size + 4;
    try { return JSON.parse((await this.read(size)).toString('utf8')); }
    catch (_) { throw new Error('会话归档元数据无效'); }
  }
  async *rest() {
    while (await this.available()) {
      const data = this.chunk.subarray(this.offset); this.offset = this.chunk.length;
      yield data;
    }
  }
  async close() { if (this.iterator.return) await this.iterator.return(); }
}

async function* archiveChunks(sessions, options = {}) {
  let processedBytes = 0;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_SESSION_EXPORT_BYTES;
  const limitText = maxBytes >= ONE_GB ? '1 GB' : Math.round(maxBytes / 1048576) + 'MB';
  // 「不含附件」只写在归档头：导入端据此明确告知用户只恢复了会话记录。
  const root = { type: 'archive', version: 4, count: sessions.length };
  if (options.withoutAttachments) root.withoutAttachments = true;
  yield frame(root);
  for (const session of sessions) {
    yield frame({ type: 'session', record: session.record, count: session.files.length });
    for (const file of session.files) {
      options.signal?.throwIfAborted();
      remapSessionArchivePath(file.path, session.record.id, session.record.id);
      const handle = await fs.promises.open(file.source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== file.size) throw new Error('会话附件发生变化 请重新导出');
        yield frame({ type: 'file', path: file.path, size: stat.size });
        let total = 0;
        if (stat.size) {
          for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 })) {
            options.signal?.throwIfAborted();
            total += chunk.length; processedBytes += chunk.length;
            if (processedBytes > maxBytes) throw new Error('会话超过 ' + limitText + ' 上限 请勾选不含附件或拆分导出');
            if (options.onProgress) options.onProgress(processedBytes);
            yield chunk;
          }
        }
        const after = await handle.stat();
        if (total !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('会话附件发生变化 请重新导出');
      } finally { await handle.close(); }
    }
  }
}

async function writeSessionTransfer(file, sessions, password, options = {}) {
  // 无密码包：密文与认证完全不变，只是密钥来自公开口令，导入端能自动识别。
  const passwordless = options.passwordless === true;
  const secret = passwordless ? PUBLIC_EXPORT_PASSWORD : requiredPassword(password);
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > 100) throw new Error('单次最多导出 100 个会话');
  const header = Buffer.alloc(HEADER_SIZE);
  (passwordless ? PUBLIC_MAGIC : MAGIC).copy(header);
  crypto.randomFillSync(header, 8, 28);
  const key = crypto.scryptSync(secret, header.subarray(8, 24), 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, header.subarray(24, 36));
  cipher.setAAD(header.subarray(0, 36));
  let created = false;
  try {
    options.signal?.throwIfAborted();
    await fs.promises.writeFile(file, header, { flag: 'wx', mode: 0o600 }); created = true;
    await pipeline(Readable.from(archiveChunks(sessions, options)), zlib.createGzip(), cipher,
      fs.createWriteStream(file, { flags: 'r+', start: HEADER_SIZE }), { signal: options.signal });
    const handle = await fs.promises.open(file, 'r+');
    try { await handle.write(cipher.getAuthTag(), 0, 16, 36); } finally { await handle.close(); }
  } catch (error) {
    if (created) await fs.promises.rm(file, { force: true });
    throw error;
  }
}

// 旧版兼容导出：v2 加密 JSON 信封 + base64 附件，旧客户端只认得这个格式。
// 旧版是纯文本 JSON，附件必须整段进内存，因此仍限 160MB；手动导出 1GB 请用新版 .wds。
// 超限明确报错，不能悄悄导出半个备份，也不能把内存打满。
const MAX_LEGACY_EXPORT_BYTES = 160 * 1024 * 1024;

async function writeLegacySessionTransfer(file, sessions, password, options = {}) {
  // 旧客户端不认 protected 标记，也只能按用户输入的密码解：旧版兼容导出一律要求密码。
  if (options.passwordless === true) throw new Error('旧版兼容导出不允许无密码');
  requiredPassword(password);
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > 100) throw new Error('单次最多导出 100 个会话');
  let total = 0;
  const payloadSessions = [];
  for (const session of sessions) {
    options.signal?.throwIfAborted();
    const files = [];
    for (const entry of session.files) {
      options.signal?.throwIfAborted();
      remapSessionArchivePath(entry.path, session.record.id, session.record.id);
      let info;
      try { info = await fs.promises.stat(entry.source); } catch (_) {
        throw new Error('读取会话文件失败 请检查文件是否存在或被占用');
      }
      if (!info.isFile()) throw new Error('读取会话文件失败 请检查文件是否存在或被占用');
      // 先按 stat 体积预检上限，避免单个大附件先整份读进内存再报错。
      if (total + Number(info.size || 0) > MAX_LEGACY_EXPORT_BYTES) {
        throw new Error('兼容旧版单次上限 160MB 请改用新版备份或勾选不含附件');
      }
      let data;
      try { data = await fs.promises.readFile(entry.source); } catch (_) {
        throw new Error('读取会话文件失败 请检查文件是否存在或被占用');
      }
      total += data.length;
      if (total > MAX_LEGACY_EXPORT_BYTES) {
        throw new Error('兼容旧版单次上限 160MB 请改用新版备份或勾选不含附件');
      }
      files.push({ path: entry.path, data: data.toString('base64') });
      if (options.onProgress) options.onProgress(total);
    }
    payloadSessions.push({ record: session.record, files });
  }
  const payload = { exportType: 'WorkDaddy-sessions', sessions: payloadSessions };
  if (options.withoutAttachments) payload.withoutAttachments = true;
  const text = createLegacyEncryptedExport('sessions', payload, password);
  await fs.promises.writeFile(file, text, { flag: 'wx', mode: 0o600 });
}

function importDiskSpaceError() {
  const error = new Error('磁盘剩余空间不足 无法导入该会话归档');
  error.code = 'SESSION_ARCHIVE_NO_SPACE';
  error.statusCode = 507;
  return error;
}

// 解压峰值 = 认证后的 gz（≈归档体积，直到会话结束才删除）+ 解压产物。
// 产物体积在解开前未知，只能按本次生效的解压上限预留最坏写出量；
// 平台不支持 statfs 时放行，不把检查本身变成阻断。
// 需求体积按本次生效的解压上限算，收紧上限的调用方不该被模块常量挡住。
async function ensureImportDiskSpace(directory, archiveBytes, maxDecompressedBytes) {
  let stats;
  try { stats = await fs.promises.statfs(directory); }
  catch (_) { return; }
  const free = Number(stats && stats.bsize) * Number(stats && stats.bavail);
  if (!Number.isFinite(free) || free <= 0) return;
  const ceiling = Number(maxDecompressedBytes) > 0 ? Number(maxDecompressedBytes) : MAX_DECOMPRESSED_BYTES;
  // 不能用 min(archiveBytes * 2, ...) 折算：小体积高压缩比的归档会把解压产物写到
  // 接近上限，按两倍归档体积预检挡不住，ENOSPC 会落在写到一半时并留下半成品。
  const needed = Math.max(IMPORT_SPACE_FLOOR_BYTES, archiveBytes + ceiling);
  if (free < needed) throw importDiskSpaceError();
}

async function readSessionTransfer(file, password, staging, options = {}) {
  const maxDecompressedBytes = Number(options.maxDecompressedBytes) > 0
    ? Number(options.maxDecompressedBytes) : MAX_DECOMPRESSED_BYTES;
  // Unique private staging is owned by this operation and removed on every failure.
  await fs.promises.mkdir(staging, { mode: 0o700 });
  const compressed = path.join(staging, 'authenticated.gz');
  try {
    const archiveStat = await fs.promises.stat(file);
    await ensureImportDiskSpace(staging, Number(archiveStat.size) || 0, maxDecompressedBytes);
    const handle = await fs.promises.open(file, 'r');
    const header = Buffer.alloc(HEADER_SIZE);
    let passwordless = false;
    try {
      const { bytesRead } = await handle.read(header, 0, HEADER_SIZE, 0);
      if (bytesRead !== HEADER_SIZE) throw new Error('不是有效的 WorkDaddy 会话归档');
      const magic = header.subarray(0, 8);
      if (magic.equals(PUBLIC_MAGIC)) passwordless = true;
      else if (!magic.equals(MAGIC)) throw new Error('不是有效的 WorkDaddy 会话归档');
    } finally { await handle.close(); }
    const secret = passwordless ? PUBLIC_EXPORT_PASSWORD : requiredPassword(password);
    const key = crypto.scryptSync(secret, header.subarray(8, 24), 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(24, 36));
    decipher.setAAD(header.subarray(0, 36)); decipher.setAuthTag(header.subarray(36, 52));
    // Verify the complete authentication tag before decompressing or restoring anything.
    try {
      await pipeline(fs.createReadStream(file, { start: HEADER_SIZE }), decipher,
        fs.createWriteStream(compressed, { flags: 'wx', mode: 0o600 }));
    } catch (error) {
      if (['ENOSPC', 'EACCES', 'EIO'].includes(error.code)) throw error;
      throw new Error('密码错误或导出文件已损坏');
    }
    const input = fs.createReadStream(compressed), gunzip = zlib.createGunzip();
    const pumping = pipeline(input, gunzip);
    // Attach rejection immediately; the reader also surfaces the stream failure.
    pumping.catch(() => {});
    const reader = new ChunkReader(gunzip), sessions = [];
    let extractedBytes = 0;
    let countedMetadataBytes = 0;
    function tooLargeError() {
      // 文案必须与实际常量一致：上限调整后仍写死旧数值会误导用户判断归档大小。
      const error = new Error('会话归档解压后超过 ' + Math.round(maxDecompressedBytes / 1048576) + 'MB 上限 已中止导入');
      error.code = 'SESSION_ARCHIVE_TOO_LARGE';
      error.statusCode = 413;
      return error;
    }
    function accountExtractedBytes() {
      // 元数据帧同样会写进内存并参与解压产物体积，不能只统计附件字节，
      // 否则海量空文件条目可以绕过解压上限。
      extractedBytes += reader.frameBytes - countedMetadataBytes;
      countedMetadataBytes = reader.frameBytes;
      if (extractedBytes > maxDecompressedBytes) throw tooLargeError();
    }
    try {
      const root = await reader.metadata();
      accountExtractedBytes();
      if (!root || typeof root !== 'object' || Array.isArray(root)
        || root.type !== 'archive' || root.version !== 4 || !Number.isInteger(root.count) || root.count < 1 || root.count > 100) throw new Error('会话归档元数据无效');
      if (root.withoutAttachments !== undefined && typeof root.withoutAttachments !== 'boolean') throw new Error('会话归档元数据无效');
      const ids = new Set();
      for (let i = 0; i < root.count; i++) {
        const meta = await reader.metadata();
        accountExtractedBytes();
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)
          || !meta.record || typeof meta.record !== 'object' || Array.isArray(meta.record)) throw new Error('会话归档元数据无效');
        const id = meta.record.id;
        if (meta.type !== 'session' || typeof id !== 'string' || !id || id.length > 200 || /[\x00-\x20/\\]/.test(id)
          || ids.has(id) || !Number.isInteger(meta.count) || meta.count < 0 || meta.count > MAX_FILES) throw new Error('会话归档元数据无效');
        ids.add(id);
        const files = [], paths = new Set();
        for (let j = 0; j < meta.count; j++) {
          const entry = await reader.metadata();
          accountExtractedBytes();
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)
            || entry.type !== 'file' || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('会话归档包含无效附件');
          extractedBytes += entry.size;
          if (extractedBytes > maxDecompressedBytes) throw tooLargeError();
          const relative = remapSessionArchivePath(entry.path, id, id);
          if (paths.has(relative)) throw new Error('会话归档包含重复附件路径');
          paths.add(relative);
          const source = path.join(staging, `${i}-${j}.bin`);
          await pipeline(Readable.from(reader.take(entry.size)), fs.createWriteStream(source, { flags: 'wx', mode: 0o600 }));
          files.push({ path: relative, size: entry.size, source });
        }
        sessions.push({ record: meta.record, files });
      }
      if (await reader.available()) throw new Error('会话归档包含多余数据');
      await pumping;
      await fs.promises.unlink(compressed);
      return { exportType: 'WorkDaddy-sessions', version: 4, withoutAttachments: root.withoutAttachments === true, sessions };
    } finally {
      gunzip.destroy(); input.destroy();
      await reader.close(); await pumping.catch(() => {});
    }
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function receiveSessionUpload(input, directory, options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_SESSION_UPLOAD_BYTES;
  const reader = new ChunkReader(Readable.from(boundedUploadChunks(input, maxBytes)));
  let meta;
  try {
    meta = await reader.metadata();
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      try { input.destroy(); } catch (_) {}
      throw new Error('会话归档元数据无效');
    }
  } catch (error) {
    if (error && error.code === 'SESSION_ARCHIVE_TOO_LARGE') {
      try { input.destroy(); } catch (_) {}
    }
    throw error;
  }
  // 无密码归档（WDSU）的元数据里 password 为空，不能在这里按「必填密码」拒绝；
  // 有值时才做格式校验，真正的口令规则由 readSessionTransfer 按文件头 magic 决定。
  if (meta.password !== undefined && meta.password !== null && typeof meta.password !== 'string') {
    try { input.destroy(); } catch (_) {}
    throw new Error('密码不能为空');
  }
  if (typeof meta.password === 'string' && meta.password.trim()) {
    try {
      requiredPassword(meta.password);
    } catch (error) {
      // 密码缺失/无效时不再读剩余字节，必须销毁输入流，避免连接和临时缓冲悬挂。
      try { input.destroy(); } catch (_) {}
      throw error;
    }
  }
  if (meta.targetUid !== undefined && typeof meta.targetUid !== 'string') {
    try { input.destroy(); } catch (_) {}
    throw new Error('无效的账号归属');
  }
  const file = path.join(directory, crypto.randomUUID() + '.wds');
  try {
    await pipeline(Readable.from(reader.rest()), fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
    return { file, password: meta.password, targetUid: meta.targetUid };
  } catch (error) {
    await fs.promises.rm(file, { force: true });
    if (error && error.code === 'SESSION_ARCHIVE_TOO_LARGE') {
      try { input.destroy(); } catch (_) {}
    }
    throw error;
  }
}

// Jobs belong to the daemon, so closing/reloading the renderer cannot abort an
// export. Only bounded progress metadata crosses HTTP; passwords stay in the task.
function createSessionExportJobs({ prepare, directory, brand = 'WorkDaddy', write = writeSessionTransfer, writeLegacy = writeLegacySessionTransfer }) {
  const jobs = new Map();
  let latest = null, active = null, pending = Promise.resolve();
  const publicJob = job => job ? { ...job } : null;
  function get(id) { return publicJob(id ? jobs.get(id) : latest); }
  function start(ids, password, options = {}) {
    // 兼容旧版只能给旧客户端读，旧客户端不认无密码标记，所以旧版必须带密码。
    const legacy = !!(options && options.legacy === true);
    const passwordless = !!(options && options.passwordless === true) && !legacy;
    if (!passwordless) requiredPassword(password);
    if (active) throw new Error('正在导出会话 请等待完成或取消');
    // 不含附件只在本次导出生效，不做记忆：下次打开仍是完整导出。
    const withoutAttachments = !!(options && options.withoutAttachments === true);
    const job = { id: crypto.randomUUID(), status: 'preparing', running: true, count: 0, withoutAttachments, warning: '', legacy, passwordless,
      processedBytes: 0, totalBytes: 0, percent: 0, file: '', error: '', startedAt: Date.now() };
    const controller = new AbortController();
    active = { job, controller }; latest = job; jobs.set(job.id, job);
    while (jobs.size > 10) jobs.delete(jobs.keys().next().value);
    pending = (async () => {
      let staging;
      try {
        // Yield before collecting files or deriving keys, letting POST return immediately.
        await new Promise(resolve => setImmediate(resolve));
        controller.signal.throwIfAborted();
        const sessions = await prepare(ids, { withoutAttachments });
        controller.signal.throwIfAborted();
        job.count = sessions.length;
        if (sessions && sessions.warning) {
          job.warning = String(sessions.warning);
          job.withoutAttachments = true;
        }
        job.totalBytes = sessions.reduce((sum, session) => sum + session.files.reduce((bytes, file) => bytes + file.size, 0), 0);
        const outputDir = path.resolve(await directory());
        await fs.promises.mkdir(outputDir, { recursive: true, mode: 0o700 });
        staging = await fs.promises.mkdtemp(path.join(outputDir, '.workdaddy-export-'));
        await fs.promises.chmod(staging, 0o700);
        const extension = legacy ? '.json' : '.wds';
        const stagedFile = path.join(staging, 'archive' + extension);
        job.status = 'writing';
        const writer = legacy ? writeLegacy : write;
        await writer(stagedFile, sessions, password, { signal: controller.signal, withoutAttachments, legacy, passwordless, onProgress(bytes) {
          job.processedBytes = bytes;
          job.percent = job.totalBytes ? Math.min(99, Math.floor(bytes / job.totalBytes * 100)) : 0;
        } });
        controller.signal.throwIfAborted();
        // 不含附件的归档在扩展名前加 -records，兼容旧版的加 -legacy：
        // 下载目录里一眼能分清三种包。
        const filename = brand.replace(/[^A-Za-z0-9_-]/g, '-') + '-sessions-' +
          new Date(job.startedAt).toISOString().replace(/[:.]/g, '-') + '-' + job.id +
          (withoutAttachments ? '-records' : '') + (legacy ? '-legacy' : '') + (passwordless ? '-open' : '') + extension;
        const destination = path.join(outputDir, filename);
        // Same-volume exclusive publication: never replace an existing download,
        // and never expose the final filename before GCM authentication is sealed.
        await fs.promises.link(stagedFile, destination);
        job.file = destination; job.status = 'completed'; job.percent = 100;
      } catch (error) {
        job.status = controller.signal.aborted ? 'cancelled' : 'failed';
        job.error = controller.signal.aborted ? '' : error.code === 'ENOSPC' ? '下载目录空间不足 请释放空间后重试' : String(error.message || '会话导出失败');
      } finally {
        password = null;
        if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
        job.running = false; active = null;
      }
      return publicJob(job);
    })();
    return publicJob(job);
  }
  function cancel(id) {
    if (active && active.job.id === id && active.job.status !== 'completed') {
      active.job.status = 'cancelling'; active.controller.abort();
    }
    return get(id);
  }
  return { start, get, cancel, wait: () => pending };
}

module.exports = {
  writeSessionTransfer, writeLegacySessionTransfer, readSessionTransfer, receiveSessionUpload, createSessionExportJobs,
  isSessionRecordArchivePath, MAX_SESSION_EXPORT_BYTES, MAX_SESSION_UPLOAD_BYTES, MAX_DECOMPRESSED_BYTES,
};
