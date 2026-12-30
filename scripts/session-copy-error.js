'use strict';
const { AMBIGUOUS_SESSION_ACCOUNT } = require('./account-identity');
const { currentAppName } = require('./profiles.js');

// 产品显示名的唯一来源是 PROFILES[id].appName；同步失败提示必须叫出当前产品，
// 否则 CodeDaddy 用户会被要求去更新 WorkDaddy。优先级：显式 profileId →
// WBSWITCH_PROFILE → workbuddy-cn（未知 profile 回退到缺省产品）。
// Allowlisted explanations only: arbitrary exception text may contain SQL rows,
// auth material or user input. Never send that text to the UI or task log.
function sanitizeSessionCopyError(error, profileId) {
  if (error && error.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT') return AMBIGUOUS_SESSION_ACCOUNT;
  const text = String(error && (error.code || error.message) || error || '');
  if (/SQLITE_BUSY|SQLITE_LOCKED/i.test(text)) return '会话数据库正被占用 请稍后重新同步';
  if (/EACCES|EPERM/i.test(text)) return '没有读取或写入会话文件的权限 请检查文件权限后重新同步';
  if (/ENOENT/i.test(text)) return '会话数据库或文件不存在 请确认 ' + currentAppName(profileId) + ' 已正常启动后重新同步';
  if (/ENOSPC/i.test(text)) return '磁盘空间不足 请释放空间后重新同步';
  if (/SQLITE_CORRUPT|SQLITE_NOTADB/i.test(text)) return '会话数据库无法读取 请先检查 ' + currentAppName(profileId) + ' 是否能正常打开会话';
  if (/SQLITE_ERROR/i.test(text)) return '会话数据库结构不兼容 请更新 ' + currentAppName(profileId) + ' 后重新同步';
  return '同步任务异常中断 请稍后重新同步 若仍失败 请反馈客户端版本及同步阶段';
}
module.exports = { sanitizeSessionCopyError, currentAppName };
