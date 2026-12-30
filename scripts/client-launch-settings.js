'use strict';

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

// 客户端窗口隐藏、屏幕熄灭或被其它窗口遮挡时，Chromium 会暂停/降频后台定时器与渲染进程，
// 导致凌晨自动化新建任务时页面迟迟不就绪；Windows 下默认关闭这几项后台节流，可在设置中关闭。
const BACKGROUND_THROTTLING_ARGS = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];

// Fixed allowlist only: never turn a local API payload into arbitrary Electron flags.
const SOFTWARE_RENDERING_ARGS = [
  '--disable-gpu',
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
];

const SETTINGS_FILE = 'client-launch-settings.json';

function supportsSoftwareRendering(profileId, platform) {
  return platform === 'win32' && profileId === 'workbuddy-ai';
}

function supportsBackgroundThrottling(profileId, platform) {
  return platform === 'win32';
}

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function readClientLaunchSettings(dataDir, profileId, platform = process.platform) {
  const softwareRenderingSupported = supportsSoftwareRendering(profileId, platform);
  const backgroundThrottlingSupported = supportsBackgroundThrottling(profileId, platform);
  let softwareRendering = false;
  let backgroundThrottling = backgroundThrottlingSupported;
  if (softwareRenderingSupported || backgroundThrottlingSupported) {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8'));
      if (softwareRenderingSupported) softwareRendering = !!settings && settings.softwareRendering === true;
      if (backgroundThrottlingSupported) backgroundThrottling = !settings || settings.backgroundThrottling !== false;
    } catch (_) { /* Missing or invalid settings retain the official default. */ }
  }
  return {
    softwareRenderingSupported,
    softwareRendering,
    backgroundThrottlingSupported,
    backgroundThrottling,
  };
}

function setClientLaunchSettings(dataDir, profileId, body, platform = process.platform) {
  const softwareRenderingSupported = supportsSoftwareRendering(profileId, platform);
  const backgroundThrottlingSupported = supportsBackgroundThrottling(profileId, platform);
  if (!softwareRenderingSupported && !backgroundThrottlingSupported) {
    throw invalid('当前客户端不支持此兼容设置');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('设置内容无效');
  const hasSoftwareRendering = Object.prototype.hasOwnProperty.call(body, 'softwareRendering');
  const hasBackgroundThrottling = Object.prototype.hasOwnProperty.call(body, 'backgroundThrottling');
  if (!hasSoftwareRendering && !hasBackgroundThrottling) throw invalid('没有可保存的设置项');
  if (hasSoftwareRendering) {
    if (!softwareRenderingSupported) throw invalid('当前客户端不支持软件渲染设置');
    if (typeof body.softwareRendering !== 'boolean') throw invalid('软件渲染开关值必须是布尔值');
  }
  if (hasBackgroundThrottling) {
    if (!backgroundThrottlingSupported) throw invalid('当前客户端不支持后台节流设置');
    if (typeof body.backgroundThrottling !== 'boolean') throw invalid('后台节流开关值必须是布尔值');
  }
  const current = readClientLaunchSettings(dataDir, profileId, platform);
  const next = {
    softwareRendering: hasSoftwareRendering ? body.softwareRendering : current.softwareRendering,
    backgroundThrottling: hasBackgroundThrottling ? body.backgroundThrottling : current.backgroundThrottling,
  };
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  replaceFileWithRetry(path.join(dataDir, SETTINGS_FILE),
    JSON.stringify(next, null, 2) + '\n', 0o600);
  return readClientLaunchSettings(dataDir, profileId, platform);
}

function getClientLaunchArgs(dataDir, profileId, platform = process.platform) {
  const settings = readClientLaunchSettings(dataDir, profileId, platform);
  const args = [];
  if (settings.backgroundThrottlingSupported && settings.backgroundThrottling) {
    args.push(...BACKGROUND_THROTTLING_ARGS);
  }
  if (settings.softwareRendering) {
    args.push(...SOFTWARE_RENDERING_ARGS);
  }
  return args;
}

module.exports = {
  readClientLaunchSettings,
  setClientLaunchSettings,
  getClientLaunchArgs,
  BACKGROUND_THROTTLING_ARGS,
};
