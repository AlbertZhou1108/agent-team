import { telemetryObservation } from './telemetry.mjs';
import { modelSelectionOf } from './actors.mjs';
import { describeDeclaredCapabilities } from './host-core/capabilities.mjs';
import { createHostEventIngestor } from './host-runtime/event-ingestor.mjs';
import { wrapLegacyHost } from './host-runtime/registry.mjs';
import * as turnsAgg from './aggregates/turns.mjs';

// 共享回合执行器:成员会话与 Panel 会话共用同一套回合生命周期
// (落库 -> 运行态 -> 流 -> 事件 -> 宿主调用 -> 完成/失败 -> 遥测 -> 清理)。
//
// 薄壳负责且只负责真正的差异:身份与权限、策略/工作区来源、工具集、流形状、
// 私聊同步 vs 团队异步、以及完成时的额外落库(如 Panel 私聊消息)。
export class TurnExecutor {
  constructor(bus) {
    this.bus = bus;
  }

  async run(config) {
    const bus = this.bus;
    const {
      conversation,
      actor,
      host,
      executorKind,
      executorId,
      inputs = [],
      prompt,
      instructions,
      schema,
      policy,
      previousPolicy = null,
      workspace,
      tools,
      attachments = null,
      hostEndpoint,
      liveEndpoint,
      activeTeamId = null,
      sourceUserMessageId = null,
      phaseGroupId = null,
      emit,
      executeTool,
      accepted = () => {},
      onSession,
      onPolicy,
      onStart,
      onComplete = () => null,
      onFinally = () => {},
      rememberSchema,
      createToolStream = null,
      streamFactories,
      measure,
      telemetry,
      getHostSessionId = () => hostEndpoint.session ?? null,
      nativeTurnEvent = false,
      failureDetail = true,
    } = config;

    if (conversation.group_id && bus.deletingGroups.has(conversation.group_id)) throw new Error('团队正在删除');
    const abort = new AbortController();
    const created = new Date().toISOString();
    const turnId = turnsAgg.create(bus.store, conversation, {
      executorKind,
      executorId,
      inputs,
      activeTeamId,
      sourceUserMessageId,
    });
    rememberSchema?.(turnId);

    const live = {
      endpoint: liveEndpoint,
      host,
      actor,
      executorKind,
      policy,
      workspace,
      abort,
      turnId,
      done: null,
      created,
      ...(activeTeamId ? { activeTeamId } : {}),
    };
    const { panel: panelInitial = null, team: teamInitial = null } = streamFactories(turnId);
    const handleToolDelta = createToolStream ? createToolStream(turnId) : null;
    const telemetryStarted = performance.now();

    bus.running.set(conversation.id, live);
    const streamHandle = bus.eventSink.startTurnStreams(turnId, {
      panel: panelInitial,
      team: teamInitial,
    });

    const setPhase = (phase, tool = null, publish = true) => {
      streamHandle.setPhase(phase, tool, publish);
    };

    const onApprovalRequest = async req => {
      setPhase('approval', { name: req.toolName, toolKind: req.toolKind ?? null, groupId: phaseGroupId });
      try {
        return await bus.toolApprovals.requestApproval({
          conversation: liveEndpoint,
          actor,
          groupId: conversation.group_id ?? null,
          turnId,
          callId: req.callId,
          host: actor?.host ?? telemetry?.host ?? 'unknown',
          toolName: req.toolName,
          toolKind: req.toolKind ?? null,
          summary: req.summary,
          detail: req.detail ?? {},
          command: req.command ?? null,
          filePath: req.filePath ?? null,
          filePaths: Array.isArray(req.filePaths) ? req.filePaths : null,
          allowedRoots: workspace ? [workspace] : [],
          approvalMode: policy?.approvalMode ?? 'auto',
          approvalSupported: host?.approvalSupported === true,
          signal: abort.signal,
        });
      } finally {
        const nextPhase = streamHandle.settledPhase();
        if (nextPhase) setPhase(nextPhase);
      }
    };

    const onTool = async (name, args, metadata = {}) => {
      setPhase('tool', { name, groupId: phaseGroupId });
      try {
        return await executeTool(turnId, name, args, metadata);
      } catch (error) {
        bus.eventSink.failToolMessageStream(turnId, name, args, error, metadata.nativeCallId ?? null);
        throw error;
      } finally {
        // 工具结束后回到内容阶段:有正文即输出中,否则回到思考中。
        const nextPhase = streamHandle.settledPhase();
        if (nextPhase) setPhase(nextPhase);
      }
    };

    const onTextDelta = (delta, metadata = {}) => {
      if (typeof delta !== 'string' || !delta) return;
      streamHandle.appendDelta('text', delta, 'delta', metadata);
    };

    const onReasoningDelta = (delta, metadata = {}) => {
      if (typeof delta !== 'string' || !delta) return;
      streamHandle.appendDelta('reasoning', delta, 'reasoning-delta', metadata);
    };

    // 宿主在回合真正入队(accepted)前上报的 session 先由 HostEventIngestor 暂存,
    // 避免初始化中途失败把尚未生效的宿主 session 写死进数据库(全宿主通用保护)。
    const ingestor = createHostEventIngestor({
      onAccepted: () => {
        accepted(turnId);
        emit(turnId, { type: 'framework.input_accepted' });
      },
      onNativeTurn: ref => {
        bus.store.run('INSERT OR IGNORE INTO native_turn_refs VALUES(?,?)', turnId, String(ref));
        if (nativeTurnEvent) emit(turnId, { type: 'framework.native_turn', ref: String(ref) });
      },
      onSession: value => {
        onSession?.(turnId, value);
      },
      onModel: observation => emit(turnId, { type: 'framework.model', ...observation }),
      onSelection: selection => { if (selection?.model) emit(turnId, { type: 'framework.model_selection', ...selection }); },
      onToolCallDelta: payload => handleToolDelta?.(payload),
      onTextDelta,
      onReasoningDelta,
      onPolicy: observation => {
        if (observation.signature) onPolicy(turnId, observation.signature);
        emit(turnId, { type: 'framework.policy', ...observation });
      },
      onTelemetry: observation => {
        try {
          bus.telemetry.record({
            groupId: telemetry.groupId ?? conversation.group_id ?? null,
            executorKind,
            executorId,
            endpointId: conversation.id,
            sessionKey: telemetry.sessionKey,
            turnId,
            turnKind: telemetry.turnKind,
            host: telemetry.host,
            hostSessionId: ingestor.currentSession() ?? getHostSessionId(),
            context: telemetry.context,
            observation,
          });
        } catch {
          // Telemetry is observational and must never turn a host turn into a failure.
        }
      },
      onEvent: event => { if (!bus.closing) emit(turnId, event); },
    });
    const runtime = typeof host?.runTurn === 'function'
      ? host
      : wrapLegacyHost(actor?.host ?? telemetry?.host ?? 'unknown', host);

    const promise = Promise.resolve().then(() => {
      emit(turnId, { type: 'input', text: prompt });
      try {
        bus.information.measureRules({
          groupId: measure.groupId,
          endpointId: conversation.id,
          turnId,
          schemaVersion: schema,
          instructions,
          fixed: measure.fixed,
        });
        bus.information.measureTurnInput({ groupId: measure.groupId, endpointId: conversation.id, turnId, schemaVersion: schema, prompt });
      } catch {
        // Measurement is observational and must never change the host outcome.
      }
      onStart?.(turnId);
      return runtime.runTurn({
        endpoint: hostEndpoint,
        turnId,
        workspace,
        prompt,
        instructions,
        tools,
        policy,
        previousPolicy,
        ...(attachments ? { attachments } : {}),
        signal: abort.signal,
        modelSelection: modelSelectionOf(actor),
        emitEvent: ingestor.ingest,
        onTool,
        onApprovalRequest,
      });
    });
    // done 包含落库、回调与 finally；停止调用方等待完整收尾。
    const done = (async () => {
      try {
        const result = await promise;
        ingestor.flushPendingSession();
        turnsAgg.setState(bus.store, turnId, abort.signal.aborted ? 'cancelled' : 'completed');
        emit(turnId, { type: 'framework.output', text: result });
        const persistedReply = await onComplete(turnId, result, abort);
        streamHandle.complete({ result, persistedReply });
        return result;
      } catch (error) {
        // 声明归因：只在本次回合声明了执行能力时追加。措辞只说"声明支持"，
        // 不推断失败是否由该能力导致——避免把环境问题误导成能力问题。
        const declaredNote = describeDeclaredCapabilities(policy?.capabilities);
        turnsAgg.setState(bus.store, 
          turnId,
          error.runtimeUnknown ? 'unknown' : abort.signal.aborted ? 'cancelled' : 'failed',
          { detail: failureDetail ? `${error.message}${declaredNote}` : null },
        );
        emit(turnId, { type: abort.signal.aborted ? 'framework.cancelled' : 'framework.error', error: error.message });
        streamHandle.fail({ aborted: abort.signal.aborted, error });
        throw error;
      } finally {
        try {
          bus.telemetry.record({
            groupId: telemetry.groupId ?? conversation.group_id ?? null,
            executorKind,
            executorId,
            endpointId: conversation.id,
            sessionKey: telemetry.sessionKey,
            turnId,
            turnKind: telemetry.turnKind,
            host: telemetry.host,
            hostSessionId: getHostSessionId(),
            context: telemetry.context,
            observation: telemetryObservation({
              source: 'framework.measured',
              scope: 'turn',
              aggregation: 'delta',
              timing: { executionWallMs: Math.max(0, Math.round(performance.now() - telemetryStarted)) },
              quality: { executionWallMs: 'measured' },
              completeness: { executionWallMs: 'complete' },
            }),
          });
        } catch { /* telemetry must not affect the host outcome */ }
        bus.toolApprovals.cancelForTurn(turnId, '回合已结束');
        bus.running.delete(conversation.id);
        onFinally();
      }
    })();
    live.done = done;
    return done;
  }
}
