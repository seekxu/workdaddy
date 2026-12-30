'use strict';

// CodeBuddy 在没有打开文件夹的窗口里启动时，会在 ~/CodeBuddy 下新建
// <时间戳>-<随机码> 空目录并当成工作区；每次打开都会多一个。
// 启动时带上上次真正打开过的项目文件夹，就不会再走空窗口分支。
const fs = require('fs');
const path = require('path');

const TEMP_WORKSPACE = /[\\/]CodeBuddy[\\/]\d{14}-[a-z0-9]{8}$/i;

function decodeFolderUri(uri) {
  if (typeof uri !== 'string' || !/^file:\/\//i.test(uri)) return '';
  try {
    const raw = decodeURIComponent(uri.replace(/^file:\/\//i, ''));
    // Windows 的 file:///c%3A/... 解码后是 /c:/...，去掉盘符前的斜杠才能交给 fs/spawn。
    return /^\/[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
  } catch (_) {
    return '';
  }
}

function isTempCodeBuddyWorkspace(folder) {
  return TEMP_WORKSPACE.test(String(folder || ''));
}

function pickLaunchWorkspace(storage, exists) {
  const folders = storage && storage.backupWorkspaces && Array.isArray(storage.backupWorkspaces.folders)
    ? storage.backupWorkspaces.folders
    : [];
  for (let i = folders.length - 1; i >= 0; i--) {
    const folder = decodeFolderUri(folders[i] && folders[i].folderUri);
    if (!folder || isTempCodeBuddyWorkspace(folder)) continue;
    if (typeof exists === 'function' && !exists(folder)) continue;
    return folder;
  }
  return '';
}

function getCodeBuddyLaunchWorkspaceArgs(userDataRoot, platform = process.platform) {
  if (!userDataRoot) return [];
  let storage;
  try {
    storage = JSON.parse(fs.readFileSync(path.join(userDataRoot, 'User', 'globalStorage', 'storage.json'), 'utf8'));
  } catch (_) {
    return [];
  }
  const folder = pickLaunchWorkspace(storage, (candidate) => {
    try { return fs.statSync(candidate).isDirectory(); } catch (_) { return false; }
  });
  return folder ? [folder] : [];
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const valueOf = (name) => {
    const hit = argv.find((item) => item.startsWith('--' + name + '='));
    return hit ? hit.slice(name.length + 3) : '';
  };
  const args = getCodeBuddyLaunchWorkspaceArgs(valueOf('user-data-root'), valueOf('platform') || process.platform);
  if (args.length) process.stdout.write(args[0]);
}

module.exports = { decodeFolderUri, isTempCodeBuddyWorkspace, pickLaunchWorkspace, getCodeBuddyLaunchWorkspaceArgs };
