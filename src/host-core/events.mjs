/**
 * 标准化单向宿主事件契约（HostEvent）。
 *
 * 设计边界：
 * - 单向异步可观察信号（accepted / native_turn / session / deltas / model / policy /
 *   telemetry / raw）全部收敛为统一 `HostEvent` 对象，由 `HostEventIngestor` 集中消费。
 * - 需要挂起宿主并等待同步返回结果的双向控制请求（`onTool`、`onApprovalRequest`）保留为
 *   显式 Promise 通道，绝不硬塞进单向通知流。
 */

export const HOST_EVENT_TYPES = Object.freeze([
  'accepted',
  'native_turn',
  'session',
  'text_delta',
  'reasoning_delta',
  'tool_call_delta',
  'model',
  'model_selection',
  'policy',
  'telemetry',
  'raw',
]);

export const HOST_EVENT_TYPE_SET = new Set(HOST_EVENT_TYPES);

export function isHostEventType(type) {
  return typeof type === 'string' && HOST_EVENT_TYPE_SET.has(type);
}

export function createHostEvent(type, payload = {}) {
  if (!isHostEventType(type)) {
    throw new Error(`未知宿主事件类型: ${String(type)}`);
  }
  if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
    throw new Error(`宿主事件 ${type} 的载荷必须是对象`);
  }
  return Object.freeze({
    ...(payload ?? {}),
    type,
  });
}
