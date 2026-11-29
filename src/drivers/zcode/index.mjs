import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_IMAGE_TYPES } from '../../attachments.mjs';
import { capability, capabilities, executionConditions, tokenConditions } from '../../capability-contract.mjs';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';
import { modelCatalog } from '../../host-core/catalog.mjs';
import { createHostEvent } from '../../host-core/events.mjs';
import { approvalToolCapability, browserToolCapability, memberExecutionCapabilities } from '../../host-core/execution.mjs';
import { executionPolicy, policyObservation } from '../../host-core/policy-core.mjs';
import { TRANSITION_ACTIONS, evaluateSessionTransition } from '../../host-core/transitions.mjs';
import { createHostEventIngestor } from '../../host-runtime/event-ingestor.mjs';
import { createManagedHostMonitor } from '../../host-runtime/monitor.mjs';
import { exchange } from '../../host-runtime/probe.mjs';
import {
  BROWSER_MCP_UNAVAILABLE_REASON,
  normalizeBrowserProbeResult,
  probeBrowserMcpServers,
} from '../../host-runtime/transports/browser-mcp-probe.mjs';
import { mcpConfig } from '../../host-runtime/transports/mcp-config.mjs';
import { telemetryObservation } from '../../observation.mjs';
import { createZcodeProtocol, headlessInteractionReply } from './protocol.mjs';
import { applyZcodeHome, isolatedHomeEnv, resolveZcodeLaunch, wakeZcodeAppServer, zcodeWakeFingerprint } from './wake.mjs';

const ZCODE_APPROVAL_REASON = 'ZCode 当前依赖静态执行策略，不支持运行时逐次工具审批';
const ZCODE_EFFORTS = new Set(['disabled', 'low', 'high', 'max']);

/** 未启用 shell 时，执行边界按 ZCode 会话权限模式解释。 */
export const ZCODE_TRAITS = Object.freeze({
  noShellReason: '未启用 shell；执行边界依赖 ZCode 会话权限模式',
});

export const ZCODE_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'mcp',
  worktreeSupported: true,
  toolApprovalSupported: false,
  toolApprovalReason: ZCODE_APPROVAL_REASON,
});

/**
 * 将框架受控附件映射为 ZCode `session/send` 原生 `attachments` 载荷（严格 Zod schema）。
 * 图片走 `kind: 'image'`，文本走 `kind: 'file'`，绝不把物理路径回写到用户可见消息正文。
 */
export function zcodeTurnAttachments(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  return attachments.map(item => {
    const sizeField = Number.isInteger(item?.size) && item.size >= 0 ? { sizeBytes: item.size } : {};
    if (Object.hasOwn(ATTACHMENT_IMAGE_TYPES, item?.mediaType)) {
      return {
        kind: 'image',
        filename: item.name,
        mimeType: item.mediaType,
        ...sizeField,
        localPath: item.path,
      };
    }
    if (item?.mediaType === 'text/plain') {
      return {
        kind: 'file',
        filename: item.name,
        mimeType: item.mediaType,
        ...sizeField,
        localPath: item.path,
      };
    }
    throw new Error(`ZCode 暂不支持附件类型: ${item?.mediaType ?? 'unknown'}`);
  });
}

/** zcode 的遥测能力声明：桶来自 turn/model_request 完成事件的宿主用量。 */
export function zcodeCapabilities() {
  const turnUsage = ['turn.completed payload.usage'];
  return capabilities('zcode', {
    inputTokensTotal: capability('direct', 'zcode.turn_completed', turnUsage, [...tokenConditions, 'usage.inputTokens 为完整输入（含缓存命中）']),
    uncachedInputTokens: capability('derived', 'zcode.turn_completed', ['inputTokensTotal', 'cacheReadTokens'], [...tokenConditions, 'uncachedInputTokens = inputTokensTotal - cacheReadTokens']),
    cacheReadTokens: capability('direct', 'zcode.turn_completed', turnUsage, tokenConditions),
    cacheWriteTokens: capability('direct', 'zcode.turn_completed', turnUsage, tokenConditions),
    outputTokens: capability('direct', 'zcode.turn_completed', turnUsage, tokenConditions),
    totalTokens: capability('direct', 'zcode.turn_completed', turnUsage, [...tokenConditions, '宿主直接报告 totalTokens']),
    cacheReadRatio: capability('derived', 'query.aggregate', ['cacheReadTokens', 'inputTokensTotal'], ['同一完整样本集合', '输入为 0 时不生成比例']),
    executionWallMs: capability('derived', 'framework.measured', ['run start/settle'], executionConditions),
    hostTurnWallMs: capability('derived', 'zcode.turn_events', ['turn.started 时间戳', 'turn.completed 时间戳'], executionConditions),
    lastRequestInputTokens: capability('direct', 'zcode.model_request_completed', ['model_request_completed payload.usage.inputTokens'], tokenConditions),
    contextWindowTokens: capability('direct', 'zcode.model_request_completed', ['model_request_completed payload.contextWindow'], tokenConditions),
    lastRequestInputRatio: capability('derived', 'query.aggregate', ['lastRequestInputTokens', 'contextWindowTokens'], ['模型路由匹配且窗口大于 0']),
  });
}

/** 连接探测：完成启动握手并成功列出会话即视为可用，不消耗模型额度。 */
export function probeZcode(command, { args, env, ...options } = {}) {
  let listed = false;
  return exchange(command, args ?? ['app-server', '--stdio'], {
    ...options,
    env: { ...process.env, ...env },
    receive(line, send) {
      const row = JSON.parse(line);
      if (row.method === 'startup/storagePath') {
        send({ method: 'startup/storagePathReady' });
        return;
      }
      if (row.id && row.method) {
        send({ id: row.id, result: {} });
        return;
      }
      if (row.method?.startsWith('startup/')) {
        if (!listed) {
          listed = true;
          send({ id: 1, method: 'session/list', params: {} });
        }
        return;
      }
      if (row.id === 1) {
        if (row.error) throw new Error(row.error.message || 'ZCode 会话列表响应无效');
        return { connected: true };
      }
    },
  });
}

const INPUT_FORMAT_MODALITIES = Object.freeze([
  ['supportsText', 'text'],
  ['supportsImage', 'image'],
  ['supportsAudio', 'audio'],
  ['supportsVideo', 'video'],
  ['supportsPdf', 'pdf'],
]);

function inputModalitiesOf(item) {
  const format = item?.properties?.inputFormat;
  if (!format || typeof format !== 'object') return undefined;
  const declared = INPUT_FORMAT_MODALITIES.filter(([field]) => typeof format[field] === 'boolean');
  if (!declared.length) return undefined;
  return declared.filter(([field]) => format[field] === true).map(([, modality]) => modality);
}

/** 从会话状态补丁提取模型目录。 */
function catalogFromState(available, lastUsed) {
  const models = available.map(item => ({
    key: `${item.ref?.providerId ?? ''}:${item.ref?.modelId ?? item.id}`,
    id: item.ref?.modelId ?? item.id,
    label: item.label ?? item.ref?.modelId ?? item.id,
    description: item.providerLabel ?? undefined,
    provider: item.ref?.providerId ?? null,
    contextWindow: item.contextWindow,
    inputModalities: inputModalitiesOf(item),
    reasoningEfforts: (item.reasoning?.levels ?? []).map(level => ({ id: level.value, label: level.label })),
    defaultReasoningEffort: item.reasoning?.defaultLevel ?? null,
  }));
  const used = lastUsed ?? {};
  const fallback = models[0] ?? null;
  const preferred = models.find(item =>
    item.provider === used.providerId && item.id === used.modelId) ?? null;
  const defaultModel = preferred?.id ?? fallback?.id ?? null;
  return models.map(item => ({ ...item, isDefault: item.id === defaultModel && item === (preferred ?? fallback) }));
}

/** 模型目录探测：在隔离 scratch HOME 里建临时会话并读取 model.available，不消耗模型额度。 */
async function zcodeModelCatalog(launch, home, options = {}) {
  mkdirSync(join(home, '.zcode', 'cli'), { recursive: true, mode: 0o700 });
  let available = null;
  let lastUsed = null;
  const protocol = createZcodeProtocol({
    command: launch.command,
    args: launch.args,
    env: isolatedHomeEnv(launch.env, home),
    onRequest: headlessInteractionReply,
    onNotification(row) {
      if (row.method !== 'state.updated') return;
      const model = row.params?.patch?.model;
      if (Array.isArray(model?.available) && model.available.length) {
        available = model.available;
        lastUsed = model.lastUsed ?? model.current?.ref ?? null;
      }
    },
  });
  try {
    await protocol.ready;
    const created = await protocol.request('session/create', {
      workspace: { workspacePath: home, workspaceKey: home },
      persistence: 'immediate',
    }, { timeout: 30000 });
    const settingsModel = created?.settings?.model;
    if (!available && Array.isArray(settingsModel?.available) && settingsModel.available.length) {
      available = settingsModel.available;
      lastUsed = settingsModel.lastUsed ?? settingsModel.current?.ref ?? settingsModel.current ?? null;
    }
    const deadline = Date.now() + 15000;
    while (!available) {
      options.signal?.throwIfAborted();
      if (Date.now() > deadline) throw new Error('ZCode 未提供模型目录');
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    await protocol.request('session/close', { sessionId: created?.session?.sessionId }, { timeout: 5000 }).catch(() => {});
    const models = catalogFromState(available, lastUsed);
    const defaultModel = models.find(item => item.isDefault)?.key ?? null;
    return modelCatalog({
      host: 'zcode',
      source: 'zcode.session_state',
      models,
      defaultModel,
    });
  } finally {
    await protocol.stop();
  }
}

/**
 * 对 agent_team MCP server 做 workspace 级授信：无头协议会话里没人点审批，
 * 未授信 server 的工具调用会被权限系统拒绝（Permission request failed）。
 */
export async function trustWorkspaceMcpServers(protocol, workspace, serverNames = ['agent_team']) {
  const listed = await protocol.request('mcp/list', { workspace }, { timeout: 30000 });
  for (const serverName of serverNames) {
    const server = listed?.statuses?.[serverName];
    if (!server) {
      if (serverName === 'agent_team') throw new Error('ZCode 会话未加载 agent_team MCP server；请检查 endpoint 配置');
      throw new Error(`ZCode 会话未加载 ${serverName} MCP server；请检查宿主配置`);
    }
    const trust = server.workspaceTrust;
    if (!trust?.declarationDigest || trust.trusted === true) continue;
    const result = await protocol.request('workspace/mcp/trust', {
      workspace,
      serverName,
      declarationDigest: trust.declarationDigest,
      trusted: true,
    }, { timeout: 30000 });
    if (result?.accepted === false) {
      throw new Error(`${serverName} MCP server 授信失败: ${result.reasonCode ?? 'unknown'}`);
    }
  }
}

/** agent_team 单 server 授信包装；桌面接入（desktop/zcode.mjs）复用同一入口。 */
export async function trustAgentTeamServer(protocol, workspace) {
  return trustWorkspaceMcpServers(protocol, workspace, ['agent_team']);
}

/**
 * ZCode 隔离 HOME 的 mcp.servers 合并：agent_team 永远优先；浏览器 MCP 只克隆探测到的 stdio 配置，
 * 名字冲突/形状不完整一律跳过（绝不替换 agent_team 或猜测配置）。
 */
export function zcodeMcpConfig(mcp, browserServers = []) {
  const servers = { agent_team: { command: mcp.command, args: mcp.args, env: mcp.env } };
  for (const server of Array.isArray(browserServers) ? browserServers : []) {
    const name = server?.name;
    if (typeof name !== 'string' || !name || name === 'agent_team' || servers[name]) continue;
    const entry = server?.config ?? {};
    if (typeof entry.command !== 'string' || !entry.command) continue;
    servers[name] = {
      type: 'stdio',
      command: entry.command,
      args: Array.isArray(entry.args) ? [...entry.args] : [],
      env: entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? { ...entry.env } : {},
    };
  }
  return { mcp: { servers } };
}

export function createZcodeHost({
  directory, socketPath, command = 'zcode', model, reasoningEffort, browserProbe,
}) {
  if (reasoningEffort && !ZCODE_EFFORTS.has(reasoningEffort)) throw new Error(`ZCode 思考强度无效: ${reasoningEffort}`);
  const inspectBrowserMcp = () => {
    try {
      const result = browserProbe
        ? browserProbe({ home: homedir(), env: process.env })
        : probeBrowserMcpServers({ host: 'zcode', home: homedir(), env: process.env });
      return normalizeBrowserProbeResult(result);
    } catch (error) {
      return { servers: [], reason: `${BROWSER_MCP_UNAVAILABLE_REASON}（探测异常：${error?.message ?? 'unknown'}）` };
    }
  };
  const customLifecycle = {
    installationStatus: () => ({ installing: false }),
    async checkStatus() {
      try {
        resolveZcodeLaunch({ command });
        return { status: 'available' };
      } catch (error) {
        return { status: 'missing', reason: error.message };
      }
    },
    async install() {
      throw new Error('ZCode 不可自动安装；请安装 ZCode 桌面应用，或设置 AGENT_TEAM_ZCODE_COMMAND / connect --command');
    },
  };
  const monitor = createManagedHostMonitor({
    customLifecycle,
    probe: signal => {
      const launch = resolveZcodeLaunch({ command });
      return probeZcode(launch.command, { args: launch.args, env: launch.env, signal });
    },
    runtimeCapabilitySpec: ZCODE_RUNTIME_CAPABILITY_SPEC,
  });

  async function runTurn(context) {
    const { endpoint, prompt, instructions, signal, turnId, workspace, emitEvent } = context;
    const emit = (type, payload) => emitEvent(createHostEvent(type, payload));
    const policy = executionPolicy(context);
    const transition = evaluateSessionTransition({
      endpoint,
      policy,
      attachments: context.attachments,
      rules: { supportsAttachments: true },
    });
    if (transition.action === TRANSITION_ACTIONS.REJECT) {
      throw new Error(transition.reason);
    }
    const zcodeAttachments = zcodeTurnAttachments(context.attachments);

    const launch = resolveZcodeLaunch({ command, cwd: workspace });
    const browserServers = policy.allowBrowser ? inspectBrowserMcp().servers : [];
    const home = join(directory, 'zcode-endpoints', endpoint.id);
    mkdirSync(join(home, '.zcode', 'cli'), { recursive: true, mode: 0o700 });
    const mcp = mcpConfig({ socketPath, endpoint, turnId });
    writeFileSync(join(home, '.zcode', 'cli', 'config.json'), JSON.stringify(zcodeMcpConfig(mcp, browserServers)), { mode: 0o600 });

    emit('policy', {
      observation: policyObservation('zcode', policy, {
        mode: 'zcode-permission',
        sandbox: null,
        panelAccess: context.policy?.access ?? null,
      }),
    });

    const selectedModel = context.modelSelection?.model ?? model;
    const selectedEffort = context.modelSelection?.reasoning_effort ?? reasoningEffort;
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

    let sessionId = null;
    let wakeTurnId = null;
    let turnStartedAt = null;
    let deltaText = '';
    let completedResolve;
    let completedReject;
    const completed = new Promise((resolve, reject) => {
      completedResolve = resolve;
      completedReject = reject;
    });
    completed.catch(() => {});

    const emitRequestTelemetry = payload => {
      const usage = payload.usage ?? {};
      const inputTotal = Number.isFinite(usage.inputTokens) ? usage.inputTokens : undefined;
      const cacheRead = Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : undefined;
      const uncached = inputTotal !== undefined && cacheRead !== undefined ? inputTotal - cacheRead : undefined;
      emit('telemetry', {
        observation: telemetryObservation({
          source: 'zcode.model_request_completed',
          scope: 'request',
          aggregation: 'snapshot',
          requestId: payload.requestId ?? null,
          usage: {
            ...(inputTotal !== undefined ? { inputTokensTotal: inputTotal } : {}),
            ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(Number.isFinite(usage.cacheWriteTokens) ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
            ...(Number.isFinite(usage.outputTokens) ? { outputTokens: usage.outputTokens } : {}),
            ...(Number.isFinite(payload.contextWindow) ? { contextWindowTokens: payload.contextWindow } : {}),
            ...(inputTotal !== undefined ? { lastRequestInputTokens: inputTotal } : {}),
          },
          quality: {
            inputTokensTotal: 'host_reported',
            uncachedInputTokens: 'derived',
            cacheReadTokens: 'host_reported',
            outputTokens: 'host_reported',
            contextWindowTokens: 'host_reported',
            lastRequestInputTokens: 'host_reported',
          },
          formula: { uncachedInputTokens: 'inputTokensTotal - cacheReadTokens', lastRequestInputTokens: 'usage.inputTokens' },
          context: payload.modelId ? {
            model: { provider: 'zcode', model: payload.modelId, source: 'zcode.model_request_completed', observedAt: new Date().toISOString() },
          } : undefined,
        }),
      });
    };

    const emitTurnTelemetry = (payload, resolvedTurnId, startedAt, endedAt) => {
      const usage = payload.usage ?? {};
      const inputTotal = Number.isFinite(usage.inputTokens) ? usage.inputTokens : undefined;
      const cacheRead = Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : undefined;
      const uncached = inputTotal !== undefined && cacheRead !== undefined ? inputTotal - cacheRead : undefined;
      const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : undefined;
      const wallMs = Number.isFinite(startedAt) && Number.isFinite(endedAt) ? Math.max(0, Math.round(endedAt - startedAt)) : undefined;
      emit('telemetry', {
        observation: telemetryObservation({
          source: 'zcode.turn_completed',
          scope: 'turn',
          aggregation: 'delta',
          requestId: resolvedTurnId ?? null,
          usage: {
            ...(inputTotal !== undefined ? { inputTokensTotal: inputTotal } : {}),
            ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(Number.isFinite(usage.cacheWriteTokens) ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
            ...(output !== undefined ? { outputTokens: output } : {}),
            ...(Number.isFinite(usage.totalTokens) ? { totalTokens: usage.totalTokens } : {}),
            ...(wallMs !== undefined ? { hostTurnWallMs: wallMs } : {}),
          },
          quality: {
            inputTokensTotal: 'host_reported',
            uncachedInputTokens: 'derived',
            cacheReadTokens: 'host_reported',
            outputTokens: 'host_reported',
            totalTokens: 'host_reported',
            hostTurnWallMs: 'derived',
          },
          formula: {
            uncachedInputTokens: 'inputTokensTotal - cacheReadTokens',
            hostTurnWallMs: 'turn.completed 时间戳 - turn.started 时间戳',
          },
          completeness: {
            inputTokensTotal: inputTotal !== undefined ? 'complete' : 'unknown',
            uncachedInputTokens: uncached !== undefined ? 'complete' : 'unknown',
            cacheReadTokens: cacheRead !== undefined ? 'complete' : 'unknown',
            outputTokens: output !== undefined ? 'complete' : 'unknown',
            totalTokens: Number.isFinite(usage.totalTokens) ? 'complete' : 'unknown',
            hostTurnWallMs: wallMs !== undefined ? 'complete' : 'unknown',
          },
          attempt: { id: String(resolvedTurnId ?? sessionId ?? 'zcode-turn'), state: 'succeeded' },
        }),
      });
    };

    signal.throwIfAborted();
    const protocol = createZcodeProtocol({
      command: launch.command,
      args: launch.args,
      env: isolatedHomeEnv(launch.env, home),
      onRequest: headlessInteractionReply,
      onNotification(row) {
        if (row.method !== 'session/event' || row.params?.sessionId !== sessionId) return;
        const { type, payload, timestamp, turnId: eventTurnId } = row.params;
        if (type === 'turn.started') {
          turnStartedAt ??= timestamp;
          wakeTurnId ??= eventTurnId ?? null;
        }
        const streamKind = type === 'model.streaming' ? payload?.kind : type;
        if (streamKind === 'text_delta' && typeof payload?.delta === 'string') {
          deltaText += payload.delta;
          emit('text_delta', {
            delta: payload.delta,
            metadata: {
              assistantMessageId: payload.assistantMessageId ?? null,
              done: payload.done ?? null,
              nativeTurnId: eventTurnId ?? null,
            },
          });
        } else if (streamKind === 'reasoning_delta' && typeof payload?.delta === 'string') {
          emit('reasoning_delta', {
            delta: payload.delta,
            metadata: {
              assistantMessageId: payload.assistantMessageId ?? null,
              done: payload.done ?? null,
              nativeTurnId: eventTurnId ?? null,
            },
          });
        }
        if (type === 'model_request_completed' && payload) {
          if (payload.modelId) {
            emit('model', {
              observation: { phase: 'assistant', model: payload.modelId, provider: 'zcode', source: 'zcode.model_request_completed' },
            });
          }
          emitRequestTelemetry(payload);
        }
        if (type === 'turn.completed') {
          if (payload?.usage) emitTurnTelemetry(payload, wakeTurnId, turnStartedAt, timestamp);
          if (payload?.modelId) {
            emit('model', {
              observation: { phase: 'usage', models: [payload.modelId], provider: 'zcode', source: 'zcode.turn_completed' },
            });
          }
          completedResolve(payload ?? {});
        }
        if (type === 'turn.failed') {
          const message = payload?.error?.message ?? payload?.message ?? 'ZCode 回合执行失败';
          completedReject(new Error(String(message)));
        }
      },
    });

    signal.addEventListener('abort', () => {
      if (sessionId) protocol.request('session/stop', { sessionId }, { timeout: 10000 }).catch(() => {});
      completedReject(Object.assign(new Error('回合已中断'), { isAbort: true }));
      protocol.stop();
    }, { once: true });

    let turnTimer = null;
    try {
      signal.throwIfAborted();
      await protocol.ready;
      let sessionResponse = null;
      if (endpoint.session) {
        sessionId = endpoint.session;
        sessionResponse = await protocol.request('session/resume', { sessionId }, { timeout: 60000 });
        emit('session', { sessionId });
      } else {
        sessionResponse = await protocol.request('session/create', {
          workspace: { workspacePath: workspace, workspaceKey: workspace },
          persistence: 'immediate',
        }, { timeout: 60000 });
        sessionId = sessionResponse?.session?.sessionId;
        if (!sessionId) throw new Error('ZCode 会话创建未返回 sessionId');
        emit('session', { sessionId });
      }
      if (selectedModel) {
        const availableModels = sessionResponse?.settings?.model?.available;
        const matchedProvider = Array.isArray(availableModels)
          ? availableModels.find(item => (item?.ref?.modelId ?? item?.id) === selectedModel)?.ref?.providerId ?? null
          : null;
        const providerId = context.modelSelection?.model_provider
          ?? matchedProvider
          ?? sessionResponse?.session?.model?.providerId
          ?? null;
        await protocol.request('session/setModel', {
          sessionId,
          model: {
            providerId,
            modelId: selectedModel,
            ...(selectedEffort ? { options: { reasoningLevel: selectedEffort } } : {}),
          },
        }, { timeout: 30000 });
      }
      if (selectedEffort) {
        await protocol.request('session/setThoughtLevel', { sessionId, thoughtLevel: selectedEffort }, { timeout: 30000 });
      }
      if (selectedModel || selectedEffort) {
        emit('model_selection', {
          selection: { model: selectedModel ?? null, reasoning_effort: selectedEffort ?? null },
        });
      }
      await trustWorkspaceMcpServers(protocol, { workspacePath: workspace, workspaceKey: workspace }, [
        'agent_team',
        ...browserServers.map(server => server.name),
      ]);
      await protocol.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' }, { timeout: 30000 });
      const userPrompt = prompt?.trim() ? prompt : (zcodeAttachments.length ? '请查看附件并回复。' : prompt);
      const content = instructions ? `${instructions}\n\n当前输入：\n${userPrompt}` : userPrompt;
      const accepted = await protocol.request('session/send', {
        sessionId,
        content,
        ...(zcodeAttachments.length ? { attachments: zcodeAttachments } : {}),
      }, { timeout: 60000 });
      if (accepted?.accepted === false) throw new Error('ZCode 会话拒绝回合输入');
      emit('accepted');
      turnTimer = setTimeout(() => {
        if (sessionId) protocol.request('session/stop', { sessionId }, { timeout: 10000 }).catch(() => {});
        completedReject(Object.assign(new Error('ZCode 回合超过 15 分钟，已请求停止，结果待核实'), { runtimeUnknown: true }));
      }, 900000);
      const turn = await completed;
      const final = typeof turn?.response === 'string' && turn.response.trim()
        ? turn.response
        : deltaText;
      if (!final?.trim()) throw new Error('ZCode 未返回可确认的结果');
      return final;
    } finally {
      clearTimeout(turnTimer);
      await protocol.stop();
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
    telemetryCapabilities: zcodeCapabilities(),
    executionCapabilities({ mode, allowShell, allowBrowser }) {
      const report = memberExecutionCapabilities(ZCODE_TRAITS, { mode, allowShell });
      const browser = allowBrowser === true && report.effectivePolicy !== 'communication'
        ? inspectBrowserMcp()
        : { servers: [], reason: null };
      return {
        ...report,
        ...browserToolCapability({
          effectivePolicy: report.effectivePolicy,
          requested: allowBrowser === true,
          supported: browser.servers.length > 0,
          reason: browser.servers.length ? null : browser.reason ?? BROWSER_MCP_UNAVAILABLE_REASON,
        }),
        ...approvalToolCapability({ supported: false, reason: ZCODE_APPROVAL_REASON }),
      };
    },
    approvalSupported: false,
    approvalReason: ZCODE_APPROVAL_REASON,
    supportsPanelAccess({ access }) {
      return ['read-only', 'workspace-write', 'full-access'].includes(access)
        ? { supported: true }
        : { supported: false, reason: '未知私人访问级别' };
    },
    async listModels(options = {}) {
      const launch = resolveZcodeLaunch({ command });
      return zcodeModelCatalog(launch, join(directory, 'zcode-catalog-home'), options);
    },
    runTurn,
    async run(context) {
      const ingestor = createHostEventIngestor(context);
      const result = await runTurn({
        ...context,
        emitEvent: ingestor.ingest,
      });
      ingestor.flushPendingSession();
      return result;
    },
  };
}

export const zcodeDriver = Object.freeze({
  id: 'zcode',
  displayName: 'ZCode',
  factory: createZcodeHost,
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
  traits: ZCODE_TRAITS,
  approvalSupported: false,
  approvalReason: ZCODE_APPROVAL_REASON,
  runtimeCapabilitySpec: ZCODE_RUNTIME_CAPABILITY_SPEC,
  telemetryCapabilities: zcodeCapabilities,
  desktopConversationIdentity: 'manual',
  wake: {
    id: 'zcode-app-server',
    fingerprint({ command, threadId, mcpConfig }) {
      return zcodeWakeFingerprint({ command, threadId, mcpConfig });
    },
    wake(args) {
      const launch = resolveZcodeLaunch({ command: args.command, cwd: args.cwd });
      return wakeZcodeAppServer({
        ...launch,
        env: applyZcodeHome(launch.env),
        sessionId: args.threadId,
        text: args.text,
        cwd: args.cwd,
        mcpConfig: args.mcpConfig,
        timeout: args.timeout,
      });
    },
  },
  skill: { mode: 'shared', dir: home => join(home ?? homedir(), '.agents', 'skills', 'agent-team') },
  discoverControllerSession(env) {
    // ZCode 的 MCP 子进程不注入会话 id；bash 子进程的变量作兜底，
    // 主控会话通常经 connect --session 显式绑定。
    const session = env.ZCODE_SESSION_ID?.trim();
    return session ? { session, clearExistingSession: false } : null;
  },
});
