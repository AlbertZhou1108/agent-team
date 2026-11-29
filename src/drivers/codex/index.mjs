import { homedir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_IMAGE_TYPES } from '../../attachments.mjs';
import { capability, capabilities, executionConditions, tokenConditions } from '../../capability-contract.mjs';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';
import { modelCatalog } from '../../host-core/catalog.mjs';
import { createHostEvent } from '../../host-core/events.mjs';
import { approvalToolCapability, browserToolCapability, memberExecutionCapabilities } from '../../host-core/execution.mjs';
import { attachmentManifest, executionPolicy, policyObservation } from '../../host-core/policy-core.mjs';
import { TRANSITION_ACTIONS, evaluateSessionTransition } from '../../host-core/transitions.mjs';
import { createHostEventIngestor } from '../../host-runtime/event-ingestor.mjs';
import { createManagedHostMonitor } from '../../host-runtime/monitor.mjs';
import { createJsonRpcStdioTransport } from '../../host-runtime/transports/json-rpc-stdio.mjs';
import { telemetryObservation } from '../../observation.mjs';
import { version } from '../../version.mjs';
import { worktreeGitWritableRoots } from '../../workspace/worktree.mjs';
import { codexPolicyConfig, codexSandboxConfig } from './policy.mjs';
import { probeCodex } from './probe.mjs';
import { codexWakeFingerprint, wakeCodexAppServer } from './wake.mjs';

/** 项目操作依赖沙箱命令；只读策略下仍保留只读沙箱 shell。 */
export const CODEX_TRAITS = Object.freeze({
  requiresShellForProject: true,
  readOnlyKeepsShell: true,
});

export const CODEX_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'native',
  browserDetail: '按成员/团队权限启用原生浏览器与 Computer Use。',
  worktreeSupported: true,
  toolApprovalSupported: true,
  toolApprovalDetail: '支持 App-Server JSON-RPC untrusted 策略拦截 Shell 与文件写入。',
});

// turn/start 输入:正文保持用户原文;文本走受控内部文件清单(模型用文件工具读取),
// PNG/JPEG 附加原生 localImage;清单与图片只进宿主调用输入,不回写消息正文。
export function codexTurnInput(prompt, attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  const images = list
    .filter(item => Object.hasOwn(ATTACHMENT_IMAGE_TYPES, item.mediaType))
    .map(item => ({ type: 'localImage', path: item.path }));
  const manifest = attachmentManifest(list.filter(item => item.mediaType === 'text/plain'));
  return [{ type: 'text', text: manifest ? `${prompt}\n\n[附件文件清单]\n${manifest}` : prompt }, ...images];
}

/** codex 的遥测能力声明:原生事件里的桶与质量语义由适配器自己声明。 */
export function codexCapabilities() {
  return capabilities('codex', {
    inputTokensTotal: capability('direct', 'codex.thread_token_usage', ['thread/tokenUsage/updated.total.inputTokens'], tokenConditions),
    uncachedInputTokens: capability('derived', 'codex.thread_token_usage', ['total.inputTokens', 'total.cachedInputTokens', 'total.cacheWriteInputTokens'], tokenConditions),
    cacheReadTokens: capability('direct', 'codex.thread_token_usage', ['total.cachedInputTokens'], tokenConditions),
    cacheWriteTokens: capability('direct', 'codex.thread_token_usage', ['total.cacheWriteInputTokens'], tokenConditions),
    outputTokens: capability('direct', 'codex.thread_token_usage', ['total.outputTokens'], tokenConditions),
    totalTokens: capability('direct', 'codex.thread_token_usage', ['total.totalTokens'], tokenConditions),
    cacheReadRatio: capability('derived', 'query.aggregate', ['cacheReadTokens', 'inputTokensTotal'], ['同一完整样本集合', '输入为 0 时不生成比例']),
    executionWallMs: capability('derived', 'framework.measured', ['run start/settle'], executionConditions),
    hostTurnWallMs: capability('direct', 'codex.turn_completed', ['turn/completed.durationMs'], ['宿主成功报告回合结束耗时']),
    lastRequestInputTokens: capability('direct', 'codex.token_usage_last', ['tokenUsage.last.inputTokens'], ['按原生回合身份关联', '恢复会话的旧回合通知不得覆盖当前回合']),
    contextWindowTokens: capability('direct', 'codex.token_usage', ['tokenUsage.modelContextWindow'], ['与最近请求采样来自同一模型路由']),
    lastRequestInputRatio: capability('derived', 'query.aggregate', ['lastRequestInputTokens', 'contextWindowTokens'], ['模型路由匹配且窗口大于 0']),
  });
}

/**
 * 事件上下文解析:优先按事件 threadId;引擎偶尔漏带/写错 threadId 时,
 * 若只有一个活跃回合就退回它,避免"回合完成但文本丢失"。
 */
export function resolveEventContext(active, threadId) {
  return active.get(threadId) ?? (active.size === 1 ? [...active.values()][0] : undefined);
}

/** 回合文本:item/completed 优先,缺失时用流式累积兜底。 */
export function turnText(live) {
  return live?.text || live?.streamed || '';
}

export function createCodexHost({ command = 'codex', model, reasoningEffort, env = {} }) {
  const monitor = createManagedHostMonitor({
    adapter: 'codex',
    configuredCommand: command,
    setCommand: value => { command = value; },
    probe: signal => probeCodex(command, { signal }),
    runtimeCapabilitySpec: CODEX_RUNTIME_CAPABILITY_SPEC,
  });

  let transport = null;
  let init = null;
  let serverNames = [];
  let forceStopping = false;
  const active = new Map();
  const ended = new Map();
  const waits = new Map();
  const usageBaselines = new Map();
  const turnBaselines = new Map();
  const emittedTurns = new Set();

  const fail = (error, { force = forceStopping } = {}) => {
    const failure = force
      ? Object.assign(new Error('Codex 回合已强制停止'), { aborted: true, forceStopped: true })
      : Object.assign(error, { runtimeUnknown: true });
    for (const entry of waits.values()) {
      clearTimeout(entry.timer);
      entry.reject(failure);
    }
    waits.clear();
    ended.clear();
    const target = transport;
    transport = null;
    init = null;
    target?.fail(failure);
  };

  function request(method, params, timeout = 60000) {
    if (!transport) {
      return Promise.reject(Object.assign(new Error(`Codex ${method} 未就绪`), { runtimeUnknown: true }));
    }
    return transport.request(method, params, { timeout, runtimeUnknownOnTimeout: true });
  }

  async function handleServerRequest(method, params, row) {
    const context = resolveEventContext(active, params?.threadId);
    if (!context) {
      return { __jsonRpcError: { code: -32601, message: 'Unowned or unsupported request' } };
    }
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const rawCmd = params?.command;
      const parsedCmd = Array.isArray(params?.parsedCmd) ? params.parsedCmd.map(item => item?.cmd).filter(Boolean).join(' ') : '';
      const cmd = Array.isArray(rawCmd) ? rawCmd.join(' ') : String(rawCmd ?? parsedCmd ?? '');
      try {
        const verdict = context.onApprovalRequest
          ? await context.onApprovalRequest({
            callId: String(params?.itemId ?? params?.callId ?? row.id),
            toolKind: 'shell',
            toolName: 'commandExecution',
            summary: cmd || '执行 Shell 命令',
            command: cmd,
            detail: {
              command: cmd,
              cwd: params?.cwd ?? context.workspace,
              reason: params?.reason ?? null,
            },
          })
          : { allow: true };
        return { decision: verdict?.allow ? 'accept' : 'decline' };
      } catch {
        return { decision: 'decline' };
      }
    }
    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const rawChanges = Array.isArray(params?.changes)
        ? params.changes
        : context.startedItems?.get(String(params?.itemId ?? ''))?.changes;
      const changePaths = Array.isArray(rawChanges)
        ? rawChanges.map(item => item?.path).filter(p => typeof p === 'string' && p.trim())
        : [];
      const filePath = params?.filePath ?? params?.path ?? changePaths[0] ?? null;
      const filePaths = changePaths.length ? changePaths : (filePath ? [filePath] : []);
      try {
        const verdict = context.onApprovalRequest
          ? await context.onApprovalRequest({
            callId: String(params?.itemId ?? params?.callId ?? row.id),
            toolKind: 'file_write',
            toolName: 'fileChange',
            summary: filePaths.length > 1 ? `修改 ${filePaths.length} 个文件（${filePath} 等）` : filePath ? `修改文件 ${filePath}` : '修改工作区文件',
            filePath,
            filePaths,
            detail: {
              filePath,
              filePaths,
              changes: rawChanges ?? null,
              reason: params?.reason ?? null,
            },
          })
          : { allow: true };
        return { decision: verdict?.allow ? 'accept' : 'decline' };
      } catch {
        return { decision: 'decline' };
      }
    }
    if (method !== 'item/tool/call') {
      return { __jsonRpcError: { code: -32601, message: 'Unowned or unsupported request' } };
    }
    const name = params.tool;
    if (!name?.startsWith('agent_team_')) {
      return { __jsonRpcError: { code: -32601, message: 'Unowned tool' } };
    }
    try {
      const value = await context.onTool(name.slice(11), params.arguments, { nativeCallId: params.callId });
      return { contentItems: [{ type: 'inputText', text: JSON.stringify(value) }], success: true };
    } catch (error) {
      return { contentItems: [{ type: 'inputText', text: error.message }], success: false };
    }
  }

  function handleNotification(row) {
    const context = resolveEventContext(active, row.params?.threadId);
    if (row.method === 'thread/tokenUsage/updated' && context) {
      const usage = row.params?.tokenUsage;
      const nativeTurnId = row.params?.turnId;
      const threadId = row.params?.threadId;
      const total = usage?.total;
      if (context.currentNativeTurnId && nativeTurnId && String(nativeTurnId) !== String(context.currentNativeTurnId)) {
        context.emit('telemetry', {
          observation: telemetryObservation({
            source: 'codex.thread_token_usage',
            scope: 'turn',
            aggregation: 'delta',
            nativeTurnId,
            requestId: 'restored-old-turn',
            anomalies: [{
              code: 'overlapping_sources',
              fields: ['inputTokensTotal', 'outputTokens', 'totalTokens'],
              detail: '恢复会话收到旧回合累计通知；已路由到原回合且未覆盖其既有回合用量',
              observedAt: new Date().toISOString(),
              raw: { nativeTurnId, currentNativeTurnId: context.currentNativeTurnId },
            }],
            attempt: { id: String(nativeTurnId), state: 'unknown' },
          }),
        });
      } else if (total) {
        const prior = usageBaselines.get(threadId);
        const turnKey = `${threadId}:${nativeTurnId}`;
        if (prior !== undefined) {
          if (!turnBaselines.has(turnKey)) turnBaselines.set(turnKey, prior);
          const baseline = turnBaselines.get(turnKey);
          if (baseline !== null) {
            const delta = {
              inputTokensTotal: total.inputTokens - baseline.inputTokens,
              cacheReadTokens: total.cachedInputTokens - baseline.cachedInputTokens,
              cacheWriteTokens: total.cacheWriteInputTokens - baseline.cacheWriteInputTokens,
              outputTokens: total.outputTokens - baseline.outputTokens,
              totalTokens: total.totalTokens - baseline.totalTokens,
            };
            const negative = Object.values(delta).some(value => Number.isFinite(value) && value < 0);
            if (negative) {
              context.emit('telemetry', {
                observation: telemetryObservation({
                  source: 'codex.thread_token_usage',
                  scope: 'turn',
                  aggregation: 'delta',
                  nativeTurnId,
                  anomalies: [{
                    code: 'count_regression',
                    fields: Object.keys(delta),
                    detail: 'Codex 累计计数回退，未生成回合用量',
                    observedAt: new Date().toISOString(),
                    raw: { baseline, total },
                  }],
                  attempt: { id: String(nativeTurnId ?? threadId), state: 'unknown' },
                }),
              });
            } else if (!emittedTurns.has(turnKey) || Object.values(delta).some(value => value !== 0)) {
              context.emit('telemetry', {
                observation: telemetryObservation({
                  source: 'codex.thread_token_usage',
                  scope: 'turn',
                  aggregation: 'delta',
                  nativeTurnId,
                  usage: {
                    ...delta,
                    uncachedInputTokens: delta.inputTokensTotal - delta.cacheReadTokens - delta.cacheWriteTokens,
                  },
                  quality: { uncachedInputTokens: 'derived' },
                  formula: { uncachedInputTokens: 'inputTokensTotal - cacheReadTokens - cacheWriteTokens' },
                  completeness: {
                    inputTokensTotal: 'complete',
                    uncachedInputTokens: 'complete',
                    cacheReadTokens: 'complete',
                    cacheWriteTokens: 'complete',
                    outputTokens: 'complete',
                    totalTokens: 'complete',
                  },
                  attempt: { id: String(nativeTurnId ?? threadId), state: 'succeeded' },
                }),
              });
              emittedTurns.add(turnKey);
            }
          }
          usageBaselines.set(threadId, {
            inputTokens: total.inputTokens,
            cachedInputTokens: total.cachedInputTokens,
            cacheWriteInputTokens: total.cacheWriteInputTokens,
            outputTokens: total.outputTokens,
            totalTokens: total.totalTokens,
          });
        }
      }
      if (usage && (usage.last || usage.modelContextWindow)) {
        context.emit('telemetry', {
          observation: telemetryObservation({
            source: 'codex.token_usage',
            scope: 'request',
            aggregation: 'snapshot',
            nativeTurnId,
            context: {
              lastRequestInputTokens: usage.last?.inputTokens,
              contextWindowTokens: usage.modelContextWindow,
              model: context.telemetryModel ?? null,
            },
            completeness: { lastRequestInputTokens: 'complete', contextWindowTokens: 'complete' },
          }),
        });
      }
    }
    if (row.method === 'turn/completed' && context) {
      const turn = row.params?.turn;
      if (turn) {
        context.emit('telemetry', {
          observation: telemetryObservation({
            source: 'codex.turn_completed',
            scope: 'turn',
            aggregation: 'delta',
            nativeTurnId: turn.id,
            timing: { hostTurnWallMs: turn.durationMs },
            completeness: { hostTurnWallMs: Number.isFinite(turn.durationMs) ? 'complete' : 'unknown' },
            attempt: { id: String(turn.id), state: turn.status === 'completed' ? 'succeeded' : 'failed' },
          }),
        });
      }
    }
    if (row.method === 'item/started' && row.params?.item?.id && context) {
      context.startedItems ??= new Map();
      context.startedItems.set(String(row.params.item.id), row.params.item);
    }
    if (row.method === 'item/started' && row.params?.item?.type === 'collabAgentToolCall' && context) {
      const turnId = row.params.turnId;
      const error = new Error('Codex 原生子 Agent/协同工具不属于团队回合，已请求中断；请只结束当前回合，由框架投递下一条消息');
      context.violation ??= error;
      const waiter = waits.get(turnId);
      if (waiter) { clearTimeout(waiter.timer); waits.delete(turnId); waiter.reject(error); }
      request('turn/interrupt', { threadId: row.params.threadId, turnId }, 10000).catch(() => {});
    }
    if (
      row.method === 'item/started'
      && row.params?.item?.type === 'dynamicToolCall'
      && row.params.item.tool?.startsWith('agent_team_')
      && context
    ) {
      context.emit('tool_call_delta', {
        payload: {
          callId: row.params.item.id,
          name: row.params.item.tool.slice(11),
          argumentsDelta: JSON.stringify(row.params.item.arguments ?? {}),
          complete: true,
        },
      });
    }
    if (row.method === 'item/completed' && row.params?.item?.type === 'agentMessage' && context) {
      context.text = row.params.item.text ?? '';
    }
    if (row.method === 'item/agentMessage/delta' && context && typeof row.params?.delta === 'string') {
      context.streamed = (context.streamed ?? '') + row.params.delta;
      context.emit('text_delta', {
        delta: row.params.delta,
        metadata: {
          itemId: row.params.itemId ?? null,
          nativeTurnId: row.params.turnId ?? null,
        },
      });
    }
    if (row.method === 'item/reasoning/textDelta' && context && typeof row.params?.delta === 'string') {
      context.emit('reasoning_delta', {
        delta: row.params.delta,
        metadata: {
          itemId: row.params.itemId ?? null,
          nativeTurnId: row.params.turnId ?? null,
        },
      });
    }
    if (row.method === 'turn/completed' && row.params?.turn) {
      const turn = row.params.turn;
      const waiter = waits.get(turn.id);
      if (waiter) { clearTimeout(waiter.timer); waits.delete(turn.id); waiter.resolve(turn); }
      else ended.set(turn.id, turn);
    }
  }

  async function ready() {
    if (init) return init;
    let currentTransport = null;
    init = (async () => {
      currentTransport = createJsonRpcStdioTransport({
        command,
        args: ['app-server', '--stdio'],
        env,
        stderrLimit: 2000,
        exitErrorMessage: ({ code, signal, stderr }) => `Codex app-server 退出 (${code ?? signal})：${stderr}`,
        onLine(row) {
          if (transport !== currentTransport) return true;
          const context = resolveEventContext(active, row.params?.threadId);
          if (context) {
            context.events ??= [];
            if (context.events.length < 200) context.events.push(row.method);
            context.emit('raw', { event: row });
          }
          return false;
        },
        onRequest: handleServerRequest,
        onNotification: handleNotification,
        onExit(error) {
          if (transport === currentTransport) fail(error);
        },
      });
      transport = currentTransport;
      await request('initialize', { clientInfo: { name: 'agent-team', version }, capabilities: { experimentalApi: true } });
      currentTransport.notify('initialized');
      const configuration = await request('config/read', { includeLayers: false });
      serverNames = Object.keys(configuration.config?.mcp_servers ?? {});
    })().catch(error => {
      if (transport === currentTransport) {
        transport = null;
        init = null;
      }
      currentTransport?.stop().catch(() => {});
      throw error;
    });
    return init;
  }

  async function runTurn(context) {
    await ready();
    const { endpoint, prompt, instructions, signal, emitEvent } = context;
    const emit = (type, payload) => emitEvent(createHostEvent(type, payload));
    const selectedModel = context.modelSelection?.model ?? model;
    const selectedEffort = context.modelSelection?.reasoning_effort ?? reasoningEffort;
    if (signal.aborted) throw new Error('回合已中断');
    const policy = executionPolicy(context);

    const config = codexPolicyConfig(policy, serverNames);
    const signature = JSON.stringify({ config, tools: context.tools.map(t => t.name) });
    const transition = evaluateSessionTransition({
      endpoint,
      policy,
      previousPolicy: context.previousPolicy,
      nextSignature: signature,
      attachments: context.attachments,
      rules: {
        supportsAttachments: true,
        requiresShellForProject: true,
        noShellRejectReason: 'Codex项目操作需要允许沙箱命令；请调整群策略或成员安排',
        enforceImmutableSignature: true,
        resetRequiredReason: 'Codex会话工具配置已变更或尚未验证；请由用户reset-session后重新建立，不会静默切换会话',
        supportsInPlaceModelOverride: true,
      },
    });
    if (transition.action === TRANSITION_ACTIONS.REJECT || transition.action === TRANSITION_ACTIONS.REQUIRE_RESET) {
      throw new Error(transition.reason);
    }

    const extraWritableRoots = policy.mode === 'workspace-write' ? worktreeGitWritableRoots(context.workspace) : [];
    const { sandbox, turnSandboxPolicy } = codexSandboxConfig(policy, context.workspace, extraWritableRoots);
    const approvalPolicy = policy.mode !== 'communication' && policy.approvalMode === 'ask' ? 'untrusted' : 'never';
    const options = {
      cwd: context.workspace,
      approvalPolicy,
      sandbox,
      developerInstructions: instructions,
      ...(selectedModel ? { model: selectedModel } : {}),
      config,
    };
    const turnOverrides = {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort ? { effort: selectedEffort } : {}),
    };

    if (selectedModel || selectedEffort) {
      emit('model', {
        observation: {
          phase: 'requested',
          model: selectedModel ?? null,
          reasoningEffort: selectedEffort ?? null,
          source: context.modelSelection ? 'member.selection' : 'adapter.config',
        },
      });
    }

    const result = endpoint.session
      ? await request('thread/resume', { threadId: endpoint.session, ...options })
      : await request('thread/start', {
        ...options,
        dynamicTools: context.tools.map(tool => ({
          type: 'function',
          name: `agent_team_${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    const thread = result.thread.id;
    emit('policy', {
      observation: {
        ...policyObservation('codex', policy, {
          config,
          turnSandbox: turnSandboxPolicy.type,
          tools: context.tools.map(t => t.name),
        }),
        signature,
      },
    });
    emit('model', {
      observation: {
        phase: 'session',
        model: result.model,
        provider: result.modelProvider,
        reasoningEffort: result.reasoningEffort,
        source: endpoint.session ? 'codex.thread_resume' : 'codex.thread_start',
      },
    });
    if (result.model) {
      emit('model_selection', {
        selection: {
          model: result.model,
          reasoning_effort: result.reasoningEffort ?? null,
        },
      });
    }
    emit('session', { sessionId: thread });

    const live = {
      ...context,
      emit,
      text: '',
      streamed: '',
      telemetryModel: result.model
        ? {
          provider: result.modelProvider ?? null,
          model: result.model,
          source: endpoint.session ? 'codex.thread_resume' : 'codex.thread_start',
          observedAt: new Date().toISOString(),
        }
        : null,
    };
    if (!usageBaselines.has(thread)) {
      usageBaselines.set(thread, endpoint.session
        ? null
        : { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalTokens: 0 });
    }
    active.set(thread, live);

    let turn;
    const interrupt = () => {
      if (turn) request('turn/interrupt', { threadId: thread, turnId: turn.id }, 10000).catch(() => {});
    };
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      if (signal.aborted) throw new Error('回合已中断');
      turn = (await request('turn/start', {
        threadId: thread,
        input: codexTurnInput(prompt, context.attachments),
        approvalPolicy,
        sandboxPolicy: turnSandboxPolicy,
        ...turnOverrides,
      })).turn;
      emit('native_turn', { ref: turn.id });
      live.currentNativeTurnId = turn.id;
      emit('accepted');
      if (signal.aborted) interrupt();
      if (live.violation) throw live.violation;
      const complete = ended.get(turn.id) ?? await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waits.delete(turn.id);
          interrupt();
          reject(Object.assign(new Error('Codex 回合超过 15 分钟，已请求中断，停止结果待核实'), { runtimeUnknown: true }));
        }, 900000);
        waits.set(turn.id, { resolve, reject, timer });
      });
      ended.delete(turn.id);
      if (complete.status !== 'completed') throw new Error(complete.error?.message ?? `Codex 回合 ${complete.status}`);
      const text = turnText(live);
      if (!text.trim()) {
        const events = (live.events ?? []).join(', ') || '无事件';
        throw new Error(`Codex 回合完成但没有返回文本（收到 ${live.events?.length ?? 0} 条事件：${events.slice(0, 400)}）`);
      }
      return text;
    } finally {
      signal.removeEventListener('abort', interrupt);
      active.delete(thread);
    }
  }

  return {
    __hostRuntimeV2: true,
    installationStatus: monitor.installationStatus,
    checkStatus: monitor.checkStatus,
    install: monitor.install,
    connectionStatus: monitor.connectionStatus,
    probeConnection: monitor.probeConnection,
    cancelProbe: monitor.cancelProbe,
    capabilitiesPayload: monitor.capabilitiesPayload,
    sessionKey({ policy }) { return policy.domain ?? (policy.mode === 'communication' ? 'communication' : 'project'); },
    async listModels() {
      await ready();
      const models = [];
      let cursor = null;
      do {
        const page = await request('model/list', { cursor, includeHidden: false, limit: 100 });
        models.push(...(page.data ?? []).map(item => ({
          id: item.id ?? item.model,
          label: item.displayName ?? item.id ?? item.model,
          description: item.description,
          inputModalities: item.inputModalities,
          reasoningEfforts: (item.supportedReasoningEfforts ?? []).map(effort => ({
            id: effort.reasoningEffort,
            label: effort.reasoningEffort,
            description: effort.description,
          })),
          defaultReasoningEffort: item.defaultReasoningEffort,
          isDefault: item.isDefault === true,
        })));
        cursor = page.nextCursor ?? null;
      } while (cursor);
      const preferred = models.find(item => item.isDefault) ?? models[0];
      return modelCatalog({ host: 'codex', source: 'codex.model/list', models, defaultModel: preferred?.id ?? null });
    },
    supportsPolicy({ policy }) {
      return policy.mode === 'communication' || policy.allowShell
        ? { supported: true }
        : { supported: false, reason: '当前 Codex 项目模式没有独立文件编辑工具，需要群策略允许沙箱命令' };
    },
    executionCapabilities({ mode, allowShell, allowBrowser }) {
      const report = memberExecutionCapabilities(CODEX_TRAITS, { mode, allowShell });
      return {
        ...report,
        ...browserToolCapability({ effectivePolicy: report.effectivePolicy, requested: allowBrowser === true, supported: true }),
        ...approvalToolCapability({ supported: true }),
      };
    },
    approvalSupported: true,
    approvalReason: null,
    supportsPanelAccess() {
      return { supported: true };
    },
    telemetryCapabilities: codexCapabilities(),
    runTurn,
    async run(context) {
      const ingestor = createHostEventIngestor(context);
      const result = await runTurn({
        ...context,
        emitEvent: ingestor.ingest,
        onTool: context.onTool,
        onApprovalRequest: context.onApprovalRequest,
      });
      ingestor.flushPendingSession();
      return result;
    },
    async forceStop() {
      const target = transport;
      if (!target) return;
      forceStopping = true;
      try {
        await target.stop();
      } finally {
        if (transport === target) {
          fail(new Error('Codex 回合已强制停止'), { force: true });
        }
        forceStopping = false;
      }
    },
    async close() {
      await transport?.stop();
    },
  };
}

export const codexDriver = Object.freeze({
  id: 'codex',
  displayName: 'Codex',
  factory: createCodexHost,
  capabilities: Object.freeze({
    'session.deliver': true,
    'turn.observe': true,
    'exec.read': true,
    'exec.write': true,
    'exec.shell': true,
    'user.elicit': false,
    'user.notify': false,
    'telemetry.tokens.direct': true,
    'telemetry.tokens.derived': true,
    'telemetry.turn_time': true,
    'telemetry.context_window': true,
  }),
  traits: CODEX_TRAITS,
  approvalSupported: true,
  approvalReason: null,
  runtimeCapabilitySpec: CODEX_RUNTIME_CAPABILITY_SPEC,
  telemetryCapabilities: codexCapabilities,
  desktopConversationIdentity: 'thread',
  wake: {
    id: 'codex-app-server',
    fingerprint({ command, threadId, mcpConfig }) {
      return codexWakeFingerprint({ command, threadId, mcpConfig });
    },
    wake(args) {
      return wakeCodexAppServer(args);
    },
  },
  skill: { mode: 'copy', dir: home => join(home ?? homedir(), '.codex', 'skills', 'agent-team') },
  discoverControllerSession(env) {
    // 顶层 Codex 的 THREAD_ID 与 SESSION_ID 相同；multi-agent 子会话的
    // THREAD_ID 是父级不可恢复的子 thread——只能降级 pull-only。
    const thread = env.CODEX_THREAD_ID?.trim();
    const session = env.CODEX_SESSION_ID?.trim();
    if (thread && session && thread !== session) return { session: null, clearExistingSession: true };
    if (thread || session) return { session: thread || session, clearExistingSession: false };
    return null;
  },
});
