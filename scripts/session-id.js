'use strict';

// 会话 ID 统一校验：只接受可作为普通文件名的 ID，拒绝控制字符和 Windows 保留字符。
function validSessionId(id) {
  return typeof id === 'string' && !!id && id.length <= 200 &&
    !/[/\\\x00-\x1f\x7f<>:"|?*]/.test(id) && id !== '.' && id !== '..';
}

module.exports = { validSessionId };
