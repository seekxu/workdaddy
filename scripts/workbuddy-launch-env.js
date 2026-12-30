'use strict';

const fs = require('fs');
const path = require('path');

// Update origins differ from the billing/API host (CN uses codebuddy.cn there).
const UPDATE_ORIGINS = Object.freeze({
  'workbuddy-cn': 'https://www.workbuddy.cn',
  'workbuddy-ai': 'https://www.workbuddy.ai',
});

// 四产品在 Windows 都由启动器管理临时目录：TEMP/TMP 指向
// <dataDir>/client-tmp/<profile.id>，与客户端临时文件清理使用同一路径。
const ISOLATED_TEMP_PROFILES = Object.freeze(['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);

function getWorkBuddyLaunchEnv(profile, dataDir, platform = process.platform, env = process.env) {
  const childEnv = { ...env };
  if (platform !== 'win32' || profile.customTarget || !ISOLATED_TEMP_PROFILES.includes(profile.id)) return childEnv;
  const hasUpdateOrigin = Object.hasOwn(UPDATE_ORIGINS, profile.id);
  if (!dataDir || !path.isAbsolute(dataDir) ||
      (hasUpdateOrigin && (!profile.dataRoot || !path.isAbsolute(profile.dataRoot)))) {
    throw new Error('无法隔离客户端临时目录 客户端或 WorkDaddy 数据目录不是绝对路径');
  }

  // #424: the official Windows updater restores cached Setup.exe files before
  // checking its feed. Pinning the URL alone cannot exclude a sibling installer.
  // A stable profile-specific TEMP isolates the cache without deleting any files.
  // Use DATA_DIR rather than inherited TEMP so child restarts cannot nest paths.
  const tempDir = path.join(dataDir, 'client-tmp', profile.id);
  try {
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error('无法创建客户端独立临时目录 请检查 WorkDaddy 数据目录的写入权限', { cause: error });
  }
  const overrides = {
    TEMP: tempDir,
    TMP: tempDir,
  };
  if (hasUpdateOrigin) {
    Object.assign(overrides, {
      WORKBUDDY_UPDATE_URL: UPDATE_ORIGINS[profile.id],
      WORKBUDDY_CONFIG_DIR: profile.dataRoot,
      CODEBUDDY_CONFIG_DIR: profile.dataRoot,
      WORKBUDDY_DATA_FOLDER_NAME: path.basename(profile.dataRoot),
    });
  }
  // Windows keys are case-insensitive. Remove aliases before adding canonical
  // names; Node otherwise passes only the first case variant to the child.
  for (const key of Object.keys(childEnv)) {
    if (Object.hasOwn(overrides, key.toUpperCase())) delete childEnv[key];
  }
  return Object.assign(childEnv, overrides);
}

module.exports = { getWorkBuddyLaunchEnv };
