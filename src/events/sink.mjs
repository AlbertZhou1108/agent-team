// 显式事件汇（EventSink）：统一收口历史事件落库、团队/私人流映射与 SSE 广播。
// Bus / TurnExecutor / MessageDispatch 不再直接拼接流发布逻辑。

/** @typedef {Record<string, any>} StreamPayload */
/** @typedef {{ streams: Map<string, any>, publish: (event: StreamPayload) => void }} TurnStreamChannel */

export class TurnStreamHandle {
  /**
   * @param {{
   *   turnId: string,
   *   panelInitial?: StreamPayload | null,
   *   teamInitial?: StreamPayload | null,
   *   toolStreams: import('../tools/streams.mjs').ToolStreams,
   * }} options
   */
  constructor({ turnId, panelInitial = null, teamInitial = null, toolStreams }) {
    /** @type {string} */
    this.turnId = turnId;
    /** @type {StreamPayload | null} */
    this.panelInitial = panelInitial;
    /** @type {StreamPayload | null} */
    this.teamInitial = teamInitial;
    /** @type {import('../tools/streams.mjs').ToolStreams} */
    this.toolStreams = toolStreams;
    /** @type {TurnStreamChannel[]} */
    this.sinks = [];

    if (panelInitial) {
      toolStreams.panelStreams.set(turnId, panelInitial);
      toolStreams.publishPanelStream({ type: 'start', stream: { ...panelInitial } });
      this.sinks.push({
        streams: toolStreams.panelStreams,
        publish: event => toolStreams.publishPanelStream(event),
      });
    }
    if (teamInitial) {
      toolStreams.teamStreams.set(turnId, teamInitial);
      toolStreams.publishTeamStream({ type: 'start', stream: { ...teamInitial } });
      this.sinks.push({
        streams: toolStreams.teamStreams,
        publish: event => toolStreams.publishTeamStream(event),
      });
    }
  }

  /** @param {string} phase @param {StreamPayload | null} [tool] @param {boolean} [publish] */
  setPhase(phase, tool = null, publish = true) {
    for (const sink of this.sinks) {
      const current = sink.streams.get(this.turnId);
      if (current && (current.runPhase !== phase || current.tool !== tool)) {
        current.runPhase = phase;
        current.tool = tool;
        current.updatedAt = new Date().toISOString();
        if (publish) sink.publish({ type: 'phase', stream: { ...current } });
      }
    }
  }

  /** @param {'text' | 'reasoning'} field @param {string} delta @param {string} type @param {StreamPayload} [metadata] */
  appendDelta(field, delta, type, metadata = {}) {
    // 保持原有增量负载形状：text 增量只挖空 text，reasoning 增量挖空两者。
    const blank = field === 'text' ? { text: '' } : { text: '', reasoning: '' };
    for (const sink of this.sinks) {
      const current = sink.streams.get(this.turnId);
      if (!current || current[field].length + delta.length > 2_000_000) continue;
      current[field] += delta;
      current.runPhase = field === 'text' ? 'writing' : 'thinking';
      current.tool = null;
      current.updatedAt = new Date().toISOString();
      sink.publish({ type, stream: { ...current, ...blank }, delta, metadata });
    }
  }

  /** @returns {'writing' | 'thinking' | null} */
  settledPhase() {
    const settled = this.sinks.map(sink => sink.streams.get(this.turnId)).find(Boolean);
    if (!settled) return null;
    return settled.text ? 'writing' : 'thinking';
  }

  /** @param {{ result: unknown, persistedReply?: { id?: string, seq?: number, text?: string } | null }} options */
  complete({ result, persistedReply = null }) {
    if (this.panelInitial) {
      this.toolStreams.panelStreams.delete(this.turnId);
      this.toolStreams.publishPanelStream({
        type: 'complete',
        stream: {
          ...this.panelInitial,
          text: String(result ?? this.panelInitial.text),
          updatedAt: new Date().toISOString(),
        },
      });
    }
    if (this.teamInitial) {
      this.toolStreams.teamStreams.delete(this.turnId);
      const hasPanel = Boolean(this.panelInitial);
      this.toolStreams.publishTeamStream({
        type: 'complete',
        stream: {
          ...this.teamInitial,
          text: String(hasPanel ? (persistedReply?.text ?? result ?? this.teamInitial.text) : (result ?? this.teamInitial.text)),
          updatedAt: new Date().toISOString(),
          ...(persistedReply ? { messageId: persistedReply.id, messageSeq: persistedReply.seq } : {}),
        },
      });
    }
    this.toolStreams.discardToolStreamRun(this.turnId);
  }

  /** @param {{ aborted?: boolean, error: unknown }} options */
  fail({ aborted = false, error }) {
    const errorMessage = error instanceof Error ? error.message : String(error ?? '');
    if (this.panelInitial) {
      this.toolStreams.panelStreams.delete(this.turnId);
      this.toolStreams.publishPanelStream({
        type: aborted ? 'cancelled' : 'error',
        stream: { ...this.panelInitial, updatedAt: new Date().toISOString() },
        error: errorMessage,
      });
    }
    if (this.teamInitial) {
      this.toolStreams.teamStreams.delete(this.turnId);
      this.toolStreams.publishTeamStream({
        type: aborted ? 'cancelled' : 'error',
        stream: { ...this.teamInitial, updatedAt: new Date().toISOString() },
        error: errorMessage,
      });
    }
    this.toolStreams.discardToolStreamRun(this.turnId, 'error', errorMessage);
  }
}

export class EventSink {
  /**
   * @param {{
   *   eventLog: { member: (endpointId: string, event: StreamPayload, turnId?: string | null) => any, panel: (sessionId: string, event: StreamPayload, turnId?: string | null) => any },
   *   toolStreams: import('../tools/streams.mjs').ToolStreams,
   *   emitBusEvent: (event: string, payload: any) => boolean,
   *   isClosing?: () => boolean,
   * }} options
   */
  constructor({ eventLog, toolStreams, emitBusEvent, isClosing = () => false }) {
    this.eventLog = eventLog;
    this.toolStreams = toolStreams;
    this.emitBusEvent = emitBusEvent;
    this.isClosing = isClosing;
  }

  /** @param {string} endpointId @param {StreamPayload} event @param {string | null} [turnId] */
  recordMemberEvent(endpointId, event, turnId = null) {
    return this.eventLog.member(endpointId, event, turnId);
  }

  /** @param {string} sessionId @param {StreamPayload} event @param {string | null} [turnId] */
  recordPanelEvent(sessionId, event, turnId = null) {
    return this.eventLog.panel(sessionId, event, turnId);
  }

  /** @param {string} event @param {any} payload */
  emitBus(event, payload) {
    if (this.isClosing()) return false;
    return this.emitBusEvent(event, payload);
  }

  /** @param {StreamPayload} notice */
  emitNotice(notice) {
    return this.emitBus('notice', notice);
  }

  /** @param {StreamPayload} message */
  emitMessage(message) {
    return this.emitBus('message', message);
  }

  /** @param {StreamPayload} payload */
  emitDeliveryFailure(payload) {
    return this.emitBus('delivery-failure', payload);
  }

  /** @param {StreamPayload} payload */
  emitDirectiveUpdate(payload) {
    return this.emitBus('directive-update', payload);
  }

  /** @param {StreamPayload} payload */
  emitPendingQueueUpdate(payload) {
    return this.emitBus('pending-queue-update', payload);
  }

  /** @param {string} turnId @param {{ panel?: StreamPayload | null, team?: StreamPayload | null }} [streams] */
  startTurnStreams(turnId, { panel = null, team = null } = {}) {
    return new TurnStreamHandle({
      turnId,
      panelInitial: panel,
      teamInitial: team,
      toolStreams: this.toolStreams,
    });
  }

  /** @param {string} turnId @param {string} name @param {StreamPayload} args @param {unknown} error @param {string | null} [preferredCallId] */
  failToolMessageStream(turnId, name, args, error, preferredCallId = null) {
    this.toolStreams.failToolMessageStream(turnId, name, args, error, preferredCallId);
  }
}
