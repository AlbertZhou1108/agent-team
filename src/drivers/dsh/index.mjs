import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capability, capabilities, executionConditions, tokenConditions } from '../../capability-contract.mjs';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';
import { modelCatalog } from '../../host-core/catalog.mjs';
import { createHostEvent } from '../../host-core/events.mjs';
import { approvalToolCapability, browserToolCapability, memberExecutionCapabilities } from '../../host-core/execution.mjs';
import { attachmentManifest, executionPolicy, policyObservation, sandboxMode } from '../../host-core/policy-core.mjs';
import { TRANSITION_ACTIONS, evaluateSessionTransition } from '../../host-core/transitions.mjs';
import { createHostEventIngestor } from '../../host-runtime/event-ingestor.mjs';
import { createManagedHostMonitor } from '../../host-runtime/monitor.mjs';
import { exchange } from '../../host-runtime/probe.mjs';
import {
  BROWSER_MCP_UNAVAILABLE_REASON,
  normalizeBrowserProbeResult,
  probeBrowserMcpServers,
} from '../../host-runtime/transports/browser-mcp-probe.mjs';
import { runStreamCliProcess } from '../../host-runtime/transports/stream-cli.mjs';
import { telemetryObservation } from '../../observation.mjs';
import { dshProcessEnv } from './credentials.mjs';
import { dshMcpToolPrefix, writeDshPatchFile } from './policy-config.mjs';
import { dshWakeFingerprint, wakeDshSession } from './wake.mjs';

const DSH_APPROVAL_REASON = 'DSH 为无头单次 CLI 宿主，依赖静态执行策略，不支持运行时逐次工具审批';

export const DSH_TRAITS = Object.freeze({});

export const DSH_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'mcp',
  worktreeSupported: true,
  toolApprovalSupported: false,
  toolApprovalReason: DSH_APPROVAL_REASON,
});

export async function runDshCatalogProbe(command, directory, { signal, env } = {}) {
  const patchDirectory = join(directory, 'model-catalog');
  mkdirSync(patchDirectory, { recursive: true, mode: 0o700 });
  const probeDirectory = mkdtempSync(join(patchDirectory, 'probe-'));
  const patchPath = join(probeDirectory, 'dsh.patch.json');
  writeFileSync(patchPath, JSON.stringify([
    { id: 'headless-runner', disabled: true },
    { id: 'headless-startup', disabled: true },
    { id: 'session-persistence-jsonl', config: { root: join(probeDirectory, 'sessions') } },
    { id: 'storage-json', config: { root: join(probeDirectory, 'storage') } },
    { insert: [{ id: 'agent-team-model-catalog', name: fileURLToPath(new URL('./model-catalog.mjs', import.meta.url)) }] },
  ]), { mode: 0o600 });
  try {
    return await exchange(command, ['--profile', 'headless', '--patch', patchPath], {
      cwd: probeDirectory,
      signal,
      waitForExit: true,
      env: env ?? dshProcessEnv(),
      receive(line) {
        const prefix = 'AGENT_TEAM_DSH_MODEL_CATALOG ';
        if (!line.startsWith(prefix)) return;
        const result = JSON.parse(line.slice(prefix.length));
        if (!result.ok || !Array.isArray(result.providers)) {
          throw new Error(result.failures?.map(item => item.error).join('; ') || 'DSH 没有可用模型');
        }
        return result;
      },
    });
  } finally {
    rmSync(probeDirectory, { recursive: true, force: true });
  }
}

/** dsh 的遥测能力声明:原生事件里的桶与质量语义由适配器自己声明。 */
export function dshCapabilities() {
  const dshTokens = ['assistant/message.usage.inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
  return capabilities('dsh', {
    inputTokensTotal: capability('derived', 'dsh.assistant_message_usage', dshTokens, [...tokenConditions, 'inputTokensTotal = usage.inputTokens + cacheReadTokens + cacheWriteTokens', '不与 session tokenUsage 投影相加']),
    uncachedInputTokens: capability('direct', 'dsh.assistant_message_usage', ['usage.inputTokens'], tokenConditions),
    cacheReadTokens: capability('direct', 'dsh.assistant_message_usage', ['usage.cacheReadTokens'], tokenConditions),
    cacheWriteTokens: capability('direct', 'dsh.assistant_message_usage', ['usage.cacheWriteTokens'], tokenConditions),
    outputTokens: capability('direct', 'dsh.assistant_message_usage', ['usage.outputTokens'], tokenConditions),
    totalTokens: capability('direct', 'dsh.assistant_message_usage', ['usage.totalTokens'], ['优先核对宿主 total', '不与 session 投影相加']),
    cacheReadRatio: capability('derived', 'query.aggregate', ['cacheReadTokens', 'inputTokensTotal'], ['同一完整样本集合', '输入为 0 时不生成比例']),
    executionWallMs: capability('derived', 'framework.measured', ['run start/settle'], executionConditions),
    hostTurnWallMs: capability('direct', 'dsh.turn_time', ['turn/end.time - turn/start.time'], ['插件提供原生回合起止时间']),
    lastRequestInputTokens: capability('direct', 'dsh.context_pressure', ['contextPressure.pressureTokens'], ['最近请求采样，不与 projectedTokens 混淆']),
    contextWindowTokens: capability('direct', 'dsh.context_pressure', ['contextPressure.contextWindow'], ['与压力采样同一模型路由']),
    lastRequestInputRatio: capability('derived', 'query.aggregate', ['lastRequestInputTokens', 'contextWindowTokens'], ['模型路由匹配且窗口大于 0']),
  });
}

export function createDshHost({ directory, socketPath, command = 'dsh', model, browserProbe }) {
  if (model) throw new Error('DSH 模型由其 headless profile 设置；本版本不伪造未验证的模型参数');
  const monitor = createManagedHostMonitor({
    adapter: 'dsh',
    configuredCommand: command,
    setCommand: value => { command = value; },
    probe: signal => runDshCatalogProbe(command, directory, { signal }),
    runtimeCapabilitySpec: DSH_RUNTIME_CAPABILITY_SPEC,
  });

  // DSH 的受控启动会用 headless profile，用户 patch 层里声明的 MCP 会随启动继承；
  // 只读探测这些声明，命中白名单才由 dsh/policy.mjs 放行对应工具前缀。
  const inspectBrowserMcp = () => {
    try {
      const result = browserProbe
        ? browserProbe({ home: homedir(), env: process.env })
        : probeBrowserMcpServers({ host: 'dsh', home: homedir(), env: process.env });
      return normalizeBrowserProbeResult(result);
    } catch (error) {
      return { servers: [], reason: `${BROWSER_MCP_UNAVAILABLE_REASON}（探测异常：${error?.message ?? 'unknown'}）` };
    }
  };

  async function runTurn(context) {
    const { endpoint, prompt, instructions, emitEvent } = context;
    const emit = (type, payload) => emitEvent(createHostEvent(type, payload));
    const policy = executionPolicy(context);
    // 浏览器 MCP 不克隆进 patch（同 serverName 重复注册会让 dsh 启动失败）；
    // headless profile 用户 patch 会随启动继承，因此只把探测结果交给 policy 放行工具前缀。
    const browserServers = policy.allowBrowser ? inspectBrowserMcp().servers : [];
    const patchPath = writeDshPatchFile(directory, socketPath, endpoint, context.turnId, {
      ...policy,
      access: context.policy?.access ?? null,
      workspace: context.workspace,
      tools: context.tools.map(t => `mcp__agent_team__${t.name}`),
      browserServers: browserServers
        .map(server => ({ name: server.name, toolPrefix: dshMcpToolPrefix(server.name) }))
        .filter(server => server.toolPrefix),
      modelSelection: context.modelSelection,
    });
    const args = ['headless', '--patch', patchPath, '--json'];
    if (endpoint.session) args.push('--session-id', endpoint.session);

    // TXT/PNG 走 headless read/read_image;清单只进宿主输入,不回写用户正文。
    const transition = evaluateSessionTransition({
      endpoint,
      policy,
      attachments: context.attachments,
      rules: { supportsAttachments: true },
    });
    if (transition.action === TRANSITION_ACTIONS.REJECT) {
      throw new Error(transition.reason);
    }

    const attachmentManifestText = attachmentManifest(context.attachments);
    const turnPrompt = attachmentManifestText
      ? `${prompt}\n\n[附件文件清单 - 请用 read/read_image 工具读取以下文件]\n${attachmentManifestText}`
      : prompt;
    args.push(`${instructions}\n\n当前输入：\n${turnPrompt}`);

    emit('policy', {
      observation: policyObservation('dsh', policy, {
        sessionPolicy: sandboxMode(policy.mode),
        agentScopedToolRestriction: true,
        approval: 'never',
      }),
    });

    let text;
    let end;
    let streamedText = '';
    const turnStarts = new Map();
    const emittedTurnTiming = new Set();
    // 模型路由要跟同一次请求的压力采样对齐；selection 可能晚于 projection 到达。
    const selection = context.modelSelection;
    let observedModel = selection?.model
      ? { provider: selection.model_provider ?? null, model: selection.model }
      : null;
    let pendingPressure = null;

    const emitContextPressure = (value, modelInfo) => emit('telemetry', {
      observation: telemetryObservation({
        source: 'dsh.context_pressure',
        scope: 'request',
        aggregation: 'snapshot',
        context: {
          lastRequestInputTokens: value.pressureTokens,
          contextWindowTokens: value.contextWindow,
          ...(modelInfo ? {
            model: {
              provider: modelInfo.provider ?? null,
              model: modelInfo.model,
              source: 'dsh.context_pressure',
              observedAt: new Date().toISOString(),
            },
          } : {}),
        },
        completeness: {
          lastRequestInputTokens: value.pressureTokens != null ? 'complete' : 'unknown',
          contextWindowTokens: value.contextWindow != null ? 'complete' : 'unknown',
        },
        contextSource: {
          lastRequestInputTokens: 'dsh.context_pressure',
          contextWindowTokens: 'dsh.context_pressure',
        },
      }),
    });

    await runStreamCliProcess(command, args, {
      workspace: context.workspace,
      signal: context.signal,
      env: dshProcessEnv(),
      onEvent: rawEvent => emit('raw', { event: rawEvent }),
      onRow(row) {
        const delta = row.type === 'framework.text.delta'
          ? row.text
          : row.type === 'assistant_delta'
            ? row.text ?? row.delta
            : row.type === 'message_delta' && row.role === 'assistant'
              ? row.text ?? row.delta
              : null;
        if (typeof delta === 'string' && delta) {
          streamedText += delta;
          emit('text_delta', {
            delta,
            metadata: {
              nativeTurnId: row.turn == null ? null : String(row.turn),
              step: row.step == null ? null : String(row.step),
            },
          });
        }
        if (row.type === 'framework.reasoning.delta' && typeof row.text === 'string' && row.text) {
          emit('reasoning_delta', {
            delta: row.text,
            metadata: {
              nativeTurnId: row.turn == null ? null : String(row.turn),
              step: row.step == null ? null : String(row.step),
            },
          });
        }
        if (row.type === 'framework.tool.delta') {
          emit('tool_call_delta', {
            payload: {
              callId: row.callId,
              name: row.name,
              index: row.index,
              argumentsDelta: row.argumentsDelta ?? '',
            },
          });
        }
        if (row.type === 'tool_call') {
          const input = typeof row.input === 'string'
            ? row.input
            : JSON.stringify(row.input ?? {});
          emit('tool_call_delta', {
            payload: {
              callId: row.callId,
              name: row.tool,
              index: row.index,
              argumentsDelta: input,
              complete: true,
            },
          });
        }
        if (row.type === 'framework.telemetry.event') {
          const turnRef = row.turn != null ? String(row.turn) : '';
          if (row.event === 'turn/start' && Number.isFinite(row.at)) turnStarts.set(turnRef, row.at);
          if (row.event === 'assistant/message' && row.usage) {
            const usage = row.usage;
            const inputBuckets = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
            const inputComplete = inputBuckets.every(value => Number.isFinite(value));
            const inputTotal = inputBuckets.some(value => Number.isFinite(value))
              ? inputBuckets.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
              : undefined;
            const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : undefined;
            const hostTotal = Number.isFinite(usage.totalTokens) ? usage.totalTokens : undefined;
            const totalTokens = hostTotal ?? (inputTotal !== undefined && outputTokens !== undefined ? inputTotal + outputTokens : undefined);
            const requestId = `${turnRef}:${row.step ?? ''}:${row.at ?? ''}`;
            emit('telemetry', {
              observation: telemetryObservation({
                source: 'dsh.assistant_message_usage',
                scope: 'step',
                aggregation: 'delta',
                nativeTurnId: turnRef || null,
                stepId: row.step != null ? String(row.step) : null,
                requestId,
                usage: {
                  ...(inputTotal !== undefined ? { inputTokensTotal: inputTotal } : {}),
                  ...(Number.isFinite(usage.inputTokens) ? { uncachedInputTokens: usage.inputTokens } : {}),
                  ...(Number.isFinite(usage.cacheReadTokens) ? { cacheReadTokens: usage.cacheReadTokens } : {}),
                  ...(Number.isFinite(usage.cacheWriteTokens) ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
                  ...(outputTokens !== undefined ? { outputTokens } : {}),
                  ...(totalTokens !== undefined ? { totalTokens } : {}),
                },
                quality: {
                  inputTokensTotal: 'derived',
                  totalTokens: hostTotal !== undefined ? 'host_reported' : totalTokens !== undefined ? 'derived' : 'unknown',
                },
                formula: {
                  inputTokensTotal: 'usage.inputTokens + cacheReadTokens + cacheWriteTokens',
                  ...(hostTotal === undefined && totalTokens !== undefined ? { totalTokens: 'inputTokensTotal + outputTokens' } : {}),
                },
                completeness: {
                  inputTokensTotal: inputComplete ? 'complete' : inputTotal !== undefined ? 'partial' : 'unknown',
                  uncachedInputTokens: Number.isFinite(usage.inputTokens) ? 'complete' : 'unknown',
                  cacheReadTokens: Number.isFinite(usage.cacheReadTokens) ? 'complete' : 'unknown',
                  cacheWriteTokens: Number.isFinite(usage.cacheWriteTokens) ? 'complete' : 'unknown',
                  outputTokens: outputTokens !== undefined ? 'complete' : 'unknown',
                  totalTokens: totalTokens !== undefined ? (hostTotal !== undefined || (inputComplete && outputTokens !== undefined) ? 'complete' : 'partial') : 'unknown',
                },
                attempt: { id: `dsh:${turnRef}`, state: 'succeeded' },
              }),
            });
          }
          if (row.event === 'turn/end' && !emittedTurnTiming.has(turnRef)) {
            emittedTurnTiming.add(turnRef);
            const started = turnStarts.get(turnRef);
            const wallMs = Number.isFinite(started) && Number.isFinite(row.at) ? row.at - started : null;
            emit('telemetry', {
              observation: telemetryObservation({
                source: 'dsh.turn_time',
                scope: 'turn',
                aggregation: 'delta',
                nativeTurnId: turnRef || null,
                timing: { hostTurnWallMs: wallMs },
                completeness: { hostTurnWallMs: wallMs === null ? 'unknown' : 'complete' },
                anomalies: row.reason && row.reason !== 'completed'
                  ? [{ code: 'anomaly', fields: ['hostTurnWallMs'], detail: `DSH 回合结束原因：${row.reason}`, observedAt: new Date().toISOString(), raw: { reason: row.reason } }]
                  : [],
                attempt: { id: `dsh:${turnRef}`, state: row.reason === 'completed' ? 'succeeded' : 'failed' },
              }),
            });
          }
          return;
        }
        if (row.type === 'framework.telemetry.projection') {
          if (row.key === 'contextPressure' && row.value && (row.value.pressureTokens != null || row.value.contextWindow != null)) {
            if (observedModel) emitContextPressure(row.value, observedModel);
            else pendingPressure = row.value;
          }
          return;
        }
        if (row.type === 'framework.model.selection') {
          if (row.model) {
            observedModel = { provider: row.provider ?? null, model: row.model };
            emit('model', {
              observation: {
                phase: 'session',
                model: row.model,
                provider: row.provider ?? null,
                reasoningEffort: row.reasoningEffort ?? null,
                source: 'dsh.agent_request',
              },
            });
            emit('model_selection', {
              selection: {
                model_provider: row.provider ?? null,
                model: row.model,
                reasoning_effort: row.reasoningEffort ?? null,
              },
            });
            if (pendingPressure) {
              emitContextPressure(pendingPressure, observedModel);
              pendingPressure = null;
            }
          }
          return;
        }
        if (row.type === 'status' && row.phase === 'turn_start' && row.turn !== undefined) {
          emit('native_turn', { ref: row.turn });
        }
        if (row.type === 'session') {
          emit('session', { sessionId: row.sessionId });
        }
        if (row.type === 'text') {
          if (typeof row.text === 'string' && row.text && !streamedText) {
            streamedText = row.text;
            emit('text_delta', { delta: row.text, metadata: { committed: true } });
          } else if (typeof row.text === 'string' && row.text.startsWith(streamedText) && row.text.length > streamedText.length) {
            const remainder = row.text.slice(streamedText.length);
            streamedText = row.text;
            emit('text_delta', { delta: remainder, metadata: { committed: true } });
          }
        }
        if (row.type === 'final') text = row.text;
        if (row.type === 'status' && row.phase === 'turn_end') end = row.reason?.kind;
        if (row.type === 'error') throw new Error(row.message ?? row.error ?? 'DSH 回合失败');
      },
    });

    // 没有 selection 时仍保留压力观测；只是模型路由缺失，由批次层标记 scope_mismatch。
    if (pendingPressure) {
      emitContextPressure(pendingPressure, null);
      pendingPressure = null;
    }
    if (text === undefined || end !== 'completed') throw new Error('DSH 未完成回合，输入接受边界尚无法确认');
    emit('accepted');
    return text;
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
    async listModels(options = {}) {
      const result = await runDshCatalogProbe(command, directory, options);
      const models = result.providers.flatMap(provider => provider.models ?? []);
      return modelCatalog({
        host: 'dsh',
        source: 'dsh.modelCatalog',
        models,
        defaultModel: models.some(item => item.key === result.defaultModel) ? result.defaultModel : null,
      });
    },
    telemetryCapabilities: dshCapabilities(),
    executionCapabilities({ mode, allowShell, allowBrowser }) {
      const report = memberExecutionCapabilities(DSH_TRAITS, { mode, allowShell });
      // DSH 无原生浏览器开关：只有 headless profile 用户 patch 里探测到真实可用的浏览器 MCP，
      // 且本轮启动会继承该配置并由 agent-team-policy 放行其工具时才点亮；否则如实 false。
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
        ...approvalToolCapability({ supported: false, reason: DSH_APPROVAL_REASON }),
      };
    },
    approvalSupported: false,
    approvalReason: DSH_APPROVAL_REASON,
    supportsPanelAccess({ access }) {
      return ['read-only', 'workspace-write', 'full-access'].includes(access)
        ? { supported: true }
        : { supported: false, reason: '未知私人访问级别' };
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

export const dshDriver = Object.freeze({
  id: 'dsh',
  displayName: 'DSH',
  factory: createDshHost,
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
  traits: DSH_TRAITS,
  approvalSupported: false,
  approvalReason: DSH_APPROVAL_REASON,
  runtimeCapabilitySpec: DSH_RUNTIME_CAPABILITY_SPEC,
  telemetryCapabilities: dshCapabilities,
  desktopConversationIdentity: 'manual',
  wake: {
    id: 'dsh-headless-resume',
    fingerprint({ command, threadId, mcpConfig }) {
      return dshWakeFingerprint({ command, threadId, mcpConfig });
    },
    wake(args) {
      return wakeDshSession(args);
    },
  },
  skill: { mode: 'shared', dir: home => join(home ?? homedir(), '.agents', 'skills', 'agent-team') },
  discoverControllerSession(env) {
    // DSH 给 bash 子进程注入 DSH_SESSION_ID；MCP stdio 子进程擦除 DSH_*，
    // 主控会话通常经 connect --session 显式绑定。
    const session = env.DSH_SESSION_ID?.trim();
    return session ? { session, clearExistingSession: false } : null;
  },
});
