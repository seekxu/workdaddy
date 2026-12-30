'use strict';

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

// 账号凭据自动续期的提前量：accessToken 约 28 天到期，提前在到期前多少天开始检查续期。
// 调用方传入 sharedDataDir()，四个产品共用同一份设置，任一端修改后立刻同步生效。
const SETTINGS_FILE = 'token-refresh-settings.json';
const ADVANCE_DAY_OPTIONS = [3, 7, 14];
const DEFAULT_ADVANCE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizeTokenRefreshAdvanceDays(value) {
  const days = Number(value);
  return ADVANCE_DAY_OPTIONS.indexOf(days) >= 0 ? days : DEFAULT_ADVANCE_DAYS;
}

function readTokenRefreshSettings(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8'));
    return { advanceDays: normalizeTokenRefreshAdvanceDays(parsed && parsed.advanceDays) };
  } catch (_) {
    return { advanceDays: DEFAULT_ADVANCE_DAYS };
  }
}

function setTokenRefreshSettings(dataDir, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('设置内容无效');
  const days = Number(body.advanceDays);
  if (ADVANCE_DAY_OPTIONS.indexOf(days) < 0) throw invalid('提前续期天数只能选择 3 天 7 天 14 天');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(path.join(dataDir, SETTINGS_FILE),
    JSON.stringify({ advanceDays: days }, null, 2) + '\n', 0o600);
  return { advanceDays: days };
}

function tokenRefreshAdvanceMs(dataDir) {
  return normalizeTokenRefreshAdvanceDays(readTokenRefreshSettings(dataDir).advanceDays) * DAY_MS;
}

module.exports = {
  TOKEN_REFRESH_ADVANCE_DAY_OPTIONS: ADVANCE_DAY_OPTIONS,
  DEFAULT_TOKEN_REFRESH_ADVANCE_DAYS: DEFAULT_ADVANCE_DAYS,
  normalizeTokenRefreshAdvanceDays,
  readTokenRefreshSettings,
  setTokenRefreshSettings,
  tokenRefreshAdvanceMs,
};
