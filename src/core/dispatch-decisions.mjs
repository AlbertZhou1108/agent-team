// 零 I/O 纯调度决策核心：集中处理发送分流、单待投递指令锁、Edit Hold 暂挂锁与两段式停机升级判断。

export const SEND_MODES = Object.freeze(['queue', 'interrupt']);
export const DEFAULT_SEND_MODE = 'queue';
export const EDIT_HOLD_TTL_MS = 60_000;
export const GRACEFUL_STOP_TIMEOUT_MS = 3_000;

/** 规范化全局发送偏好，缺省回退 'queue'，非法值显式抛错。 */
export function normalizeSendMode(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_SEND_MODE;
  if (typeof value === 'string' && SEND_MODES.includes(value)) return value;
  throw new Error(`无效的默认发送行为: ${String(value)}`);
}

/** 判断 Edit Hold 暂挂锁在当前时刻是否仍然有效。 */
export function isEditHoldActive(editHoldUntil, nowMs = Date.now()) {
  if (editHoldUntil === undefined || editHoldUntil === null || editHoldUntil === '') return false;
  const deadlineMs = typeof editHoldUntil === 'number' ? editHoldUntil : Date.parse(String(editHoldUntil));
  return Number.isFinite(deadlineMs) && deadlineMs > nowMs;
}

/** 计算下一次 Edit Hold 过期时间戳（默认 +60s）。 */
export function computeEditHoldUntil(nowMs = Date.now(), ttlMs = EDIT_HOLD_TTL_MS) {
  return new Date(nowMs + ttlMs).toISOString();
}

/**
 * 裁决用户指令发送动作（单会话最多 1 条待投递指令）。
 * @param {{ isRunning: boolean, hasPendingDirective: boolean, defaultSendMode?: string, overrideMode?: string | null }} input
 */
export function decideSendAction({
  isRunning,
  hasPendingDirective,
  defaultSendMode = DEFAULT_SEND_MODE,
  overrideMode = null,
}) {
  if (hasPendingDirective) {
    return {
      action: 'reject',
      code: 'PENDING_DIRECTIVE_EXISTS',
      status: 409,
      reason: '已有待投递指令正在排队，请先编辑、插队或撤回后再发送',
    };
  }
  if (!isRunning) {
    return { action: 'dispatch_now' };
  }
  const effectiveMode = overrideMode !== null && overrideMode !== undefined
    ? normalizeSendMode(overrideMode)
    : normalizeSendMode(defaultSendMode);
  if (effectiveMode === 'interrupt') {
    return { action: 'interrupt_and_dispatch' };
  }
  return { action: 'enqueue' };
}

/**
 * 裁决调度循环是否允许消费一条 outbox 待投递项。
 * Edit Hold 有效期内返回 hold，防止用户编辑途中前序回合收尾误消费。
 */
export function decideOutboxConsumption({
  accepted = null,
  withdrawn = null,
  editHoldUntil = null,
  isRunning = false,
  isStarting = false,
  hasUnknown = false,
  canRun = true,
  nowMs = Date.now(),
}) {
  if (accepted !== null && accepted !== undefined && accepted !== '') {
    return { action: 'skip', reason: 'already_accepted' };
  }
  if (withdrawn !== null && withdrawn !== undefined && withdrawn !== '') {
    return { action: 'skip', reason: 'withdrawn' };
  }
  if (!canRun) {
    return { action: 'skip', reason: 'group_blocked' };
  }
  if (hasUnknown) {
    return { action: 'skip', reason: 'unknown_runtime' };
  }
  if (isRunning || isStarting) {
    return { action: 'skip', reason: 'conversation_busy' };
  }
  if (isEditHoldActive(editHoldUntil, nowMs)) {
    return { action: 'hold', reason: 'edit_hold_active' };
  }
  return { action: 'consume' };
}

/** 裁决对待投递指令执行编辑、加锁、撤回或插队打断是否仍然合法。 */
export function decidePendingMutation({ accepted = null, withdrawn = null, operation }) {
  if (withdrawn !== null && withdrawn !== undefined && withdrawn !== '') {
    return {
      allowed: false,
      code: 'ALREADY_WITHDRAWN',
      status: 409,
      reason: '该指令已撤回，无法继续操作',
    };
  }
  if (accepted !== null && accepted !== undefined && accepted !== '') {
    return {
      allowed: false,
      code: 'ALREADY_ACCEPTED',
      status: 409,
      reason: '指令已被接收执行，无法编辑或撤回',
    };
  }
  return { allowed: true, operation };
}

/** 裁决两段式主动停机的下一步（礼貌等待 / 超时强杀兜底 / 已退出）。 */
export function decideStopEscalation({ elapsedMs, graceMs = GRACEFUL_STOP_TIMEOUT_MS, exited }) {
  if (exited) return { action: 'done' };
  if (elapsedMs >= graceMs) return { action: 'force_kill' };
  return { action: 'wait', remainingMs: Math.max(0, graceMs - elapsedMs) };
}
