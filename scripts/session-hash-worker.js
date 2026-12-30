'use strict';

// Session file hashing worker: only reads the file path passed by the daemon,
// streams SHA-256, and verifies the file did not change while hashing.
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const crypto = require('node:crypto');

function sameFileStat(expected, actual, size) {
  return expected.size === size && expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs && expected.ctimeMs === actual.ctimeMs;
}

async function hashFile(task) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(task.file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
    size += chunk.length;
  }
  const after = await fs.promises.stat(task.file);
  if (task.expected && !sameFileStat(task.expected, after, size)) {
    throw new Error('会话文件正在变化 请稍后重试');
  }
  return {
    hash: hash.digest('hex'),
    size,
    stat: { size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs },
  };
}

parentPort.on('message', async (task) => {
  try {
    const result = await hashFile(task);
    parentPort.postMessage({ id: task.id, ...result });
  } catch (error) {
    parentPort.postMessage({ id: task.id, error: error && error.message ? error.message : 'hash-failed' });
  }
});
