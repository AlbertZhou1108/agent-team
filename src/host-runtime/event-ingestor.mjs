import { createHostEvent, isHostEventType } from '../host-core/events.mjs';

/**
 * 统一宿主单向事件摄取器。
 *
 * 集中收敛跨宿主共有的投影纪律（特别是：宿主正式接单 `accepted` 前上报的 `session`
 * 先暂存，防止初始化失败把未生效的宿主 sessionId 写入数据库）。
 */
export function createHostEventIngestor({
  onAccepted,
  onNativeTurn,
  onSession,
  onModel,
  onSelection,
  onToolCallDelta,
  onTextDelta,
  onReasoningDelta,
  onPolicy,
  onTelemetry,
  onEvent,
} = {}) {
  let accepted = false;
  let pendingSession = null;
  let committedSession = null;

  const commitPendingSession = () => {
    if (pendingSession === null || pendingSession === committedSession) return;
    const value = pendingSession;
    committedSession = value;
    onSession?.(value);
  };

  const ingest = event => {
    if (!event || !isHostEventType(event.type)) {
      throw new Error(`无效宿主事件: ${String(event?.type)}`);
    }
    switch (event.type) {
      case 'accepted':
        accepted = true;
        commitPendingSession();
        onAccepted?.();
        return;
      case 'session':
        pendingSession = event.sessionId ?? null;
        if (accepted) commitPendingSession();
        return;
      case 'native_turn':
        onNativeTurn?.(event.ref);
        return;
      case 'text_delta':
        onTextDelta?.(event.delta, event.metadata ?? {});
        return;
      case 'reasoning_delta':
        onReasoningDelta?.(event.delta, event.metadata ?? {});
        return;
      case 'tool_call_delta':
        onToolCallDelta?.(event.payload);
        return;
      case 'model':
        onModel?.(event.observation);
        return;
      case 'model_selection':
        onSelection?.(event.selection);
        return;
      case 'policy':
        onPolicy?.(event.observation);
        return;
      case 'telemetry':
        onTelemetry?.(event.observation);
        return;
      case 'raw':
        onEvent?.(event.event);
        return;
      default:
        throw new Error(`未处理宿主事件类型: ${event.type}`);
    }
  };

  return {
    ingest,
    flushPendingSession: commitPendingSession,
    currentSession: () => pendingSession ?? committedSession,
    isAccepted: () => accepted,
    toLegacyCallbacks() {
      return {
        onAccepted: () => ingest(createHostEvent('accepted')),
        onNativeTurn: ref => ingest(createHostEvent('native_turn', { ref })),
        onSession: sessionId => ingest(createHostEvent('session', { sessionId })),
        onModel: observation => ingest(createHostEvent('model', { observation })),
        onSelection: selection => ingest(createHostEvent('model_selection', { selection })),
        onToolCallDelta: payload => ingest(createHostEvent('tool_call_delta', { payload })),
        onTextDelta: (delta, metadata) => ingest(createHostEvent('text_delta', { delta, metadata })),
        onReasoningDelta: (delta, metadata) => ingest(createHostEvent('reasoning_delta', { delta, metadata })),
        onPolicy: observation => ingest(createHostEvent('policy', { observation })),
        onTelemetry: observation => ingest(createHostEvent('telemetry', { observation })),
        onEvent: rawEvent => ingest(createHostEvent('raw', { event: rawEvent })),
      };
    },
  };
}
