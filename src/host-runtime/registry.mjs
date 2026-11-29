import { createHostEvent } from '../host-core/events.mjs';
import { assertHostContract } from '../hosts/index.mjs';

/**
 * 兼容桥（LegacyHostBridge）：把旧式只暴露 `run({ onAccepted, onTextDelta, ... })`
 * 的外部 `spec.module` 自定义宿主无缝桥接为标准 `runTurn({ emitEvent, onTool, onApprovalRequest })`
 * 接口，并保留原对象上的所有控制面方法与元数据字段。
 */
export function wrapLegacyHost(name, legacyHost) {
  assertHostContract(name, legacyHost);
  if (legacyHost.__hostRuntimeV2 === true && typeof legacyHost.runTurn === 'function') {
    return legacyHost;
  }
  const wrapped = Object.create(
    Object.getPrototypeOf(legacyHost),
    Object.getOwnPropertyDescriptors(legacyHost),
  );
  wrapped.__legacyHostBridge = true;
  wrapped.runTurn = function runTurn(turnRequest) {
    const {
      emitEvent,
      onTool,
      onApprovalRequest,
      ...legacyContext
    } = turnRequest ?? {};
    if (typeof emitEvent !== 'function') {
      return legacyHost.run(turnRequest);
    }
    return legacyHost.run({
      ...legacyContext,
      onTool,
      onApprovalRequest,
      onAccepted: () => emitEvent(createHostEvent('accepted')),
      onNativeTurn: ref => emitEvent(createHostEvent('native_turn', { ref })),
      onSession: sessionId => emitEvent(createHostEvent('session', { sessionId })),
      onModel: observation => emitEvent(createHostEvent('model', { observation })),
      onSelection: selection => emitEvent(createHostEvent('model_selection', { selection })),
      onToolCallDelta: payload => emitEvent(createHostEvent('tool_call_delta', { payload })),
      onTextDelta: (delta, metadata) => emitEvent(createHostEvent('text_delta', { delta, metadata })),
      onReasoningDelta: (delta, metadata) => emitEvent(createHostEvent('reasoning_delta', { delta, metadata })),
      onPolicy: observation => emitEvent(createHostEvent('policy', { observation })),
      onTelemetry: observation => emitEvent(createHostEvent('telemetry', { observation })),
      onEvent: event => emitEvent(createHostEvent('raw', { event })),
    });
  };
  return wrapped;
}

/**
 * 宿主注册表网关：统一管理宿主定义元数据与实例（自动经过 `wrapLegacyHost` 兼容适配）。
 */
export function createHostRegistry({ definitions = new Map(), hosts = new Map() } = {}) {
  const definitionMap = new Map(definitions);
  const hostMap = new Map();

  for (const [name, host] of hosts) {
    hostMap.set(name, wrapLegacyHost(name, host));
  }

  return {
    definitions: definitionMap,
    getDefinition: name => definitionMap.get(name),
    get: name => hostMap.get(name),
    has: name => hostMap.has(name),
    set(name, host) {
      const wrapped = wrapLegacyHost(name, host);
      hostMap.set(name, wrapped);
      return wrapped;
    },
    delete: name => hostMap.delete(name),
    entries: () => hostMap.entries(),
    values: () => hostMap.values(),
    keys: () => hostMap.keys(),
    [Symbol.iterator]: () => hostMap[Symbol.iterator](),
    async closeAll() {
      const entries = [...hostMap.values()];
      await Promise.allSettled([
        ...entries.map(host => host.cancelProbe?.()),
        ...entries.map(host => host.close?.()),
      ]);
    },
  };
}
