'use strict';

// Choose only from backups that the active profile has already accepted. The
// caller still validates and writes the complete session through CodeBuddy's
// native service; this module never handles token contents.

// 自动恢复熔断：宿主拒绝一份凭据时会立刻清空原生会话，而 daemon 每 15 秒会再写回
// 同一份备份，形成「恢复 → 被拒 → 再恢复」的死循环，并持续用死凭据打官方认证。
// 同一 uid 在一个窗口内恢复 2 次后判定宿主持续拒绝，停止恢复并要求重新登录。
const RECOVERY_WINDOW_MS = 10 * 60 * 1000;
const RECOVERY_MAX_ATTEMPTS = 2;

function normalizeRecoveryRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const uid = String(record.uid || '');
  if (!uid) return null;
  return {
    uid,
    attempts: Math.max(0, Number(record.attempts) || 0),
    windowStart: Number(record.windowStart) || 0,
    lastAttemptAt: Number(record.lastAttemptAt) || 0,
    blockedAt: Number(record.blockedAt) || 0,
  };
}

/** 当前处于熔断状态、不允许再自动恢复的 uid；窗口过期后自动失效。 */
function recoveryBlockedUid(state, now = Date.now()) {
  const record = normalizeRecoveryRecord(state && state.recovery);
  if (!record || record.blockedAt <= 0) return '';
  return now - record.blockedAt <= RECOVERY_WINDOW_MS ? record.uid : '';
}

/** 记录一次已完成的恢复；返回要持久化的新状态，窗口内累计到上限即熔断。 */
function recordRecoveryAttempt(state, uid, now = Date.now()) {
  const id = String(uid || '');
  if (!id) return null;
  const previous = normalizeRecoveryRecord(state && state.recovery);
  const withinWindow = !!(previous && previous.uid === id && now - previous.windowStart <= RECOVERY_WINDOW_MS);
  const attempts = withinWindow ? previous.attempts + 1 : 1;
  return {
    uid: id,
    attempts,
    windowStart: withinWindow ? previous.windowStart : now,
    lastAttemptAt: now,
    blockedAt: attempts >= RECOVERY_MAX_ATTEMPTS ? now : 0,
  };
}

function chooseRecoveryUid(accounts, state, lastUid, now = Date.now()) {
  if (state && state.explicitLogout === true) return '';
  const blocked = recoveryBlockedUid(state, now);
  const valid = (Array.isArray(accounts) ? accounts : [])
    .filter(account => account
      && account.authValid === true
      // 服务端已判定凭据失效（refresh 返回 401/revoked）的备份不能拿来恢复，
      // 否则写回去只会再次被宿主清空。
      && account.authRejected !== true
      && /^[A-Za-z0-9_-]{1,128}$/.test(String(account.uid || ''))
      && (!blocked || String(account.uid) !== blocked));
  const byUid = new Map(valid.map(account => [String(account.uid), account]));
  const remembered = state && String(state.uid || '');
  if (remembered && byUid.has(remembered)) return remembered;
  // 只允许恢复「宿主刚刚丢失的那个账号」。找不到就保持未登录，绝不换成另一个账号：
  // 账号过期后自动切到别的账号，会话归属还留在原账号，用户看到的就是「对话没了」。
  const last = String(lastUid || '');
  if (last && byUid.has(last)) return last;
  return '';
}

async function recoverNativeSession({ native, accounts, state, lastUid, readSession, now }) {
  if (!native || typeof readSession !== 'function') return null;
  const uid = chooseRecoveryUid(accounts, state, lastUid, now);
  if (!uid) return null;
  const session = await readSession(uid);
  const result = await native.replace(session);
  if (!result || result.uid !== uid) throw new Error('CodeBuddy 原生会话恢复未确认');
  const restored = await native.read();
  if (!restored || String(restored.account && restored.account.uid || '') !== uid) {
    throw new Error('CodeBuddy 原生会话恢复复核失败');
  }
  return { uid, session: restored };
}

module.exports = {
  RECOVERY_WINDOW_MS,
  RECOVERY_MAX_ATTEMPTS,
  recoveryBlockedUid,
  recordRecoveryAttempt,
  chooseRecoveryUid,
  recoverNativeSession,
};
