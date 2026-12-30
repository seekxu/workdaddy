'use strict';

// watchdog 单实例锁端口：与 UI 端口分开，避免 UI 端口被占用时误判成多实例。
// 新增 profile 必须在这里分到端口，否则 watchdog 会拒绝启动（见 profileLockPort）。
const PROFILE_LOCK_PORTS = Object.freeze({
  'workbuddy-cn': 47932,
  'workbuddy-ai': 47933,
  'codebuddy-cn': 47934,
  'codebuddy-intl': 47935,
});

const PROFILE_UI_PORTS = Object.freeze({
  'workbuddy-cn': Object.freeze([47832, 17832, 27832, 37832]),
  'workbuddy-ai': Object.freeze([47833, 17833, 27833, 37833]),
  'codebuddy-cn': Object.freeze([47834, 17834, 27834, 37834]),
  'codebuddy-intl': Object.freeze([47835, 17835, 27835, 37835]),
});

/** watchdog 的锁端口。返回 null 表示当前 profile 没有分配，调用方必须拒绝启动。 */
function profileLockPort(profileId) {
  const port = PROFILE_LOCK_PORTS[profileId];
  return Number.isInteger(port) ? port : null;
}

function validUiPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function profileUiPortCandidates(profileId, options = {}) {
  const fixed = PROFILE_UI_PORTS[profileId] || PROFILE_UI_PORTS['workbuddy-cn'];
  const ports = [];
  const add = (port) => {
    const value = Number(port);
    if (validUiPort(value) && !ports.includes(value)) ports.push(value);
  };
  if (fixed.includes(Number(options.persistedPort))) add(options.persistedPort);
  add(options.preferredPort);
  fixed.forEach(add);
  return ports;
}

function selectPersistedUiPort(profileId, state) {
  if (!state || state.profileId !== profileId) return null;
  const port = Number(state.port);
  return (PROFILE_UI_PORTS[profileId] || []).includes(port) ? port : null;
}

function parseUiPortState(text, profileId) {
  try { return selectPersistedUiPort(profileId, JSON.parse(String(text || ''))); } catch (_) { return null; }
}

module.exports = {
  PROFILE_UI_PORTS,
  PROFILE_LOCK_PORTS,
  parseUiPortState,
  profileLockPort,
  profileUiPortCandidates,
  selectPersistedUiPort,
  validUiPort,
};
