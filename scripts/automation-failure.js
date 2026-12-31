'use strict';

// 自动化运行失败的阶段与可读原因（#69）。
// 设计原则：
//   1. 原始错误 run.error 与日志保持原样，不覆盖、不删减；
//   2. 阶段只分三类：准备会话 / 调用模型 / 执行任务；
//   3. 可读原因只给一句话，供任务行悬停与运行记录摘要展示；
//      识别不了具体类别时回落到错误首行，仍然读不出时按阶段给兜底文案。
const FAILURE_STAGES = ['prepare_session', 'model_call', 'execute_task'];
const STAGE_LABELS = {
  prepare_session: '准备会话',
  model_call: '调用模型',
  execute_task: '执行任务',
};
const OP_STAGES = {
  'session.create': 'prepare_session',
  'session.send': 'prepare_session',
  'session.sendCurrent': 'prepare_session',
  'session.wait': 'model_call',
  'session.waitReply': 'model_call',
  'session.cloudCreate': 'model_call',
};

function normalizeFailureStage(value) {
  const stage = String(value == null ? '' : value).trim();
  return FAILURE_STAGES.includes(stage) ? stage : '';
}

function stageForOperation(op) {
  return OP_STAGES[String(op == null ? '' : op).trim()] || 'execute_task';
}

function stageLabel(value) {
  const stage = normalizeFailureStage(value);
  return stage ? STAGE_LABELS[stage] : '';
}

// 把阶段钉在错误对象上；嵌套步骤里内层先钉住，外层 catch 不覆盖。
function tagFailureStage(error, stage) {
  const key = normalizeFailureStage(stage);
  if (!key) return error;
  if (error && typeof error === 'object') {
    try {
      if (!normalizeFailureStage(error.automationStage)) {
        Object.defineProperty(error, 'automationStage', {
          value: key,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      }
    } catch (_) { /* frozen error 保持原样，由调用方按默认阶段处理 */ }
    return error;
  }
  const wrapped = new Error(String(error == null ? '' : error));
  try {
    Object.defineProperty(wrapped, 'automationStage', {
      value: key,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch (_) { /* ignore */ }
  return wrapped;
}

function errorText(error) {
  if (error == null) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error.message != null) return String(error.message);
  return String(error);
}

// 取错误首行，去掉控制字符并压缩空白，限制长度避免撑破列表。
function firstErrorLine(error, maxLength) {
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 160;
  const lines = errorText(error).replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    let cleaned = String(line || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    cleaned = cleaned.replace(/^Error:\s*/i, '');
    return cleaned.slice(0, limit);
  }
  return '';
}

function inferFailureStage(error, fallback) {
  const raw = errorText(error);
  if (/ConversationProviderRouter|incomplete provider list/i.test(raw)) return 'model_call';
  if (/(provider|模型|model).*(不可用|失败|未就绪|不完整|异常|返回)|选择会话模型|会话模型已变化|未返回确认/i.test(raw)) return 'model_call';
  if (/(会话|session).*(创建|发送|回执|变化|失败)|发送后账号已变化|未确认会话发送回执|客户端未连接|页面已切换/i.test(raw)) return 'prepare_session';
  return normalizeFailureStage(fallback) || 'execute_task';
}

function failureStageOf(error, fallback) {
  const direct = error && typeof error === 'object' ? normalizeFailureStage(error.automationStage) : '';
  if (direct) return direct;
  return inferFailureStage(error, fallback);
}

// 一句话可读原因。原始错误仍保存在 run.error 与日志里，这里只做归类或取首行。
function readableFailureReason(error, options = {}) {
  const raw = errorText(error);
  const first = firstErrorLine(raw);
  const stage = failureStageOf(error, options.stage || options.fallbackStage || 'execute_task');
  if (/incomplete provider list|ConversationProviderRouter/i.test(raw)) {
    return '模型通道返回不完整 请检查模型配置或稍后重试';
  }
  if (/finished without output/i.test(raw)) {
    return stage === 'model_call'
      ? '模型没有返回内容 请检查模型后重试'
      : '任务执行完成但没有输出内容 请展开日志查看';
  }
  if (/未确认会话发送回执|发送后账号已变化|发送后会话发生变化|消息已发送但新会话模型未确认|不会自动重发|会话发送失败|会话创建失败|无法创建会话|未确认发送结果/i.test(raw)) {
    return '会话创建或发送失败 请检查客户端后重试';
  }
  if (/(模型|model).*(未就绪|未确认|不可用|切换失败|选择失败)|选择会话模型失败|会话模型已变化|未返回确认/i.test(raw)) {
    return '模型未就绪 请检查模型选择或稍后重试';
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|network error|网络连接|连接失败/i.test(raw)) {
    return '网络连接失败 请检查网络后重试';
  }
  if (/超时|timed out|timeout/i.test(raw)) {
    return '等待超时 请稍后重试';
  }
  if (/(^|\D)(401|403)(\D|$)|未登录|登录.*(失效|过期)|凭据不可用|unauthorized|credential/i.test(raw)) {
    return '登录状态失效 请重新登录账号';
  }
  if (/(^|\D)429(\D|$)|限流|rate.?limit|too many requests|请求过于频繁/i.test(raw)) {
    return '请求过于频繁 请稍后重试';
  }
  if (/客户端未连接|页面已切换|执行上下文|Execution context|Target closed|Inspected target|未找到可注入/i.test(raw)) {
    return '客户端页面未就绪 请确认客户端窗口已打开后重试';
  }
  if (/任务已停止|用户停止/.test(raw)) return '任务已手动停止';
  if (first) return first;
  if (stage === 'prepare_session') return '准备会话失败 请检查客户端后重试';
  if (stage === 'model_call') return '调用模型失败 请稍后重试';
  return '执行任务失败 请展开日志查看原因';
}

module.exports = {
  FAILURE_STAGES,
  STAGE_LABELS,
  normalizeFailureStage,
  stageForOperation,
  stageLabel,
  tagFailureStage,
  inferFailureStage,
  failureStageOf,
  firstErrorLine,
  readableFailureReason,
};
