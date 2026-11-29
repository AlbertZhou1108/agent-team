import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { capability, capabilities, executionConditions, tokenConditions } from '../../capability-contract.mjs';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';
import { modelCatalog } from '../../host-core/catalog.mjs';
import { createHostEvent } from '../../host-core/events.mjs';
import { approvalToolCapability, browserToolCapability, memberExecutionCapabilities } from '../../host-core/execution.mjs';
import { attachmentManifest, executionPolicy, policyObservation } from '../../host-core/policy-core.mjs';
import { TRANSITION_ACTIONS, evaluateSessionTransition } from '../../host-core/transitions.mjs';
import { createHostEventIngestor } from '../../host-runtime/event-ingestor.mjs';
import { createManagedHostMonitor } from '../../host-runtime/monitor.mjs';
import {
  BROWSER_MCP_UNAVAILABLE_REASON,
  normalizeBrowserProbeResult,
  probeBrowserMcpServers,
} from '../../host-runtime/transports/browser-mcp-probe.mjs';
import { runStreamCliProcess } from '../../host-runtime/transports/stream-cli.mjs';
import { telemetryObservation } from '../../observation.mjs';
import { worktreeGitWritableRoots } from '../../workspace/worktree.mjs';
import { claudeExecutionConfig, writeClaudeMcpFile } from './policy.mjs';
import { initializeClaude, probeClaude } from './probe.mjs';
import { claudeWakeFingerprint, wakeClaudeSession } from './wake.mjs';

const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Windows 会话无法保证工作区写边界。 */
export const CLAUDE_TRAITS = Object.freeze({
  boundaryUnsupported: Object.freeze({
    platforms: Object.freeze(['win32']),
    reason: 'Claude Code 在当前 Windows 会话无法保证工作区写边界',
  }),
});

export const CLAUDE_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'mcp',
  worktreeSupported: true,
  toolApprovalSupported: true,
  toolApprovalDetail: '支持 MCP permission-prompt-tool 拦截高危工具执行。',
});

export function claudeSessionFile(sessionId, configDirectory) {
  const projects = join(configDirectory, 'projects');
  if (!existsSync(projects)) return null;
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projects, entry.name, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function readClaudeSessionMetadata(sessionId, configDirectory = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')) {
  const file = claudeSessionFile(sessionId, configDirectory);
  if (!file) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      const row = JSON.parse(line);
      if (row.type !== 'assistant') return [];
      return [{ model: row.message?.model ?? null, reasoningEffort: row.effort ?? null }];
    } catch { return []; }
  });
}

/** claude 的遥测能力声明:原生事件里的桶与质量语义由适配器自己声明。 */
export function claudeCapabilities() {
  const claudeInputs = ['result.usage.input_tokens', 'result.usage.cache_read_input_tokens', 'result.usage.cache_creation_input_tokens'];
  return capabilities('claude', {
    inputTokensTotal: capability('derived', 'claude.result_usage', claudeInputs, [...tokenConditions, 'inputTokensTotal = input_tokens + cache_read_input_tokens + cache_creation_input_tokens', 'assistant 重复事件不逐条累加']),
    uncachedInputTokens: capability('direct', 'claude.result_usage', ['result.usage.input_tokens'], [...tokenConditions, 'assistant 重复事件不逐条累加']),
    cacheReadTokens: capability('direct', 'claude.result_usage', ['result.usage.cache_read_input_tokens'], tokenConditions),
    cacheWriteTokens: capability('direct', 'claude.result_usage', ['result.usage.cache_creation_input_tokens'], tokenConditions),
    outputTokens: capability('direct', 'claude.result_usage', ['result.usage.output_tokens'], ['以 result 最终输出为准，不用 assistant 尚未结算的输出代替']),
    totalTokens: capability('derived', 'claude.result_usage', ['完整输入', 'result 最终输出'], ['输入与输出同一运行范围']),
    cacheReadRatio: capability('derived', 'query.aggregate', ['cacheReadTokens', 'inputTokensTotal'], ['同一完整样本集合', '输入为 0 时不生成比例']),
    executionWallMs: capability('derived', 'framework.measured', ['run start/settle'], executionConditions),
    hostTurnWallMs: capability('direct', 'claude.result_usage', ['result.duration_ms'], ['宿主成功报告运行汇总']),
    lastRequestInputTokens: capability('derived', 'claude.assistant_message_usage', ['assistant.message.usage 输入三桶'], ['lastRequestInputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens', '按宿主消息身份去重并更新最终值']),
    contextWindowTokens: capability('direct', 'claude.model_usage', ['result.modelUsage[model].contextWindow'], ['模型键与最近请求模型匹配']),
    lastRequestInputRatio: capability('derived', 'query.aggregate', ['lastRequestInputTokens', 'contextWindowTokens'], ['模型路由匹配且窗口大于 0']),
  });
}

export function createClaudeHost({
  directory, socketPath, command = 'claude', model, reasoningEffort,
  permissionMode: _permissionMode = 'dontAsk', allowEdits: _allowEdits = false, configDirectory,
  browserProbe,
}) {
  if (reasoningEffort && !efforts.has(reasoningEffort)) throw new Error(`Claude 思考强度无效: ${reasoningEffort}`);
  configDirectory ??= process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

  const inspectBrowserMcp = () => {
    try {
      const result = browserProbe
        ? browserProbe({ configDirectory, home: homedir(), env: process.env })
        : probeBrowserMcpServers({ host: 'claude', configDirectory, home: homedir(), env: process.env });
      return normalizeBrowserProbeResult(result);
    } catch (error) {
      return { servers: [], reason: `${BROWSER_MCP_UNAVAILABLE_REASON}（探测异常：${error?.message ?? 'unknown'}）` };
    }
  };

  const verified = new Map();
  const monitor = createManagedHostMonitor({
    adapter: 'claude',
    configuredCommand: command,
    setCommand: value => { command = value; },
    probe: signal => probeClaude(command, { configDirectory, signal }),
    runtimeCapabilitySpec: CLAUDE_RUNTIME_CAPABILITY_SPEC,
  });

  async function runTurn(context) {
    const { endpoint, prompt, instructions, emitEvent } = context;
    const emit = (type, payload) => emitEvent(createHostEvent(type, payload));
    const selectedModel = context.modelSelection?.model ?? model;
    const selectedEffort = context.modelSelection?.reasoning_effort ?? reasoningEffort;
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

    const browserServers = policy.allowBrowser ? inspectBrowserMcp().servers : [];
    const claudeConfigPath = writeClaudeMcpFile(directory, socketPath, endpoint, context.turnId, { browserServers });
    const extraWritableRoots = policy.mode === 'workspace-write' ? worktreeGitWritableRoots(context.workspace) : [];
    const { builtins, allowed, sandbox } = claudeExecutionConfig(policy, context.tools, context.workspace, browserServers, extraWritableRoots);
    const settings = { disableAllHooks: true };
    if (sandbox) settings.sandbox = sandbox;
    if (selectedEffort) settings.env = { CLAUDE_CODE_EFFORT_LEVEL: selectedEffort };
    const askApproval = policy.mode !== 'communication' && policy.approvalMode === 'ask';
    const permissionFlags = askApproval
      ? ['--permission-mode', 'default', '--permission-prompt-tool', 'mcp__agent_team__approval_request']
      : ['--permission-mode', 'dontAsk'];
    const args = [
      '-p', '--setting-sources', 'user', '--settings', JSON.stringify(settings),
      '--strict-mcp-config', '--mcp-config', claudeConfigPath,
      '--tools', builtins.join(','), '--allowedTools', allowed.join(','),
      ...permissionFlags, '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--append-system-prompt', instructions,
    ];
    if (endpoint.session) args.push('--resume', endpoint.session);
    if (selectedModel) args.push('--model', selectedModel);
    if (selectedEffort) args.push('--effort', selectedEffort);

    const attachmentManifestText = attachmentManifest(context.attachments);
    args.push('--', attachmentManifestText
      ? `${prompt}\n\n[附件文件清单 - 请用 Read 工具读取以下文件]\n${attachmentManifestText}`
      : prompt);

    emit('policy', {
      observation: policyObservation('claude', policy, {
        builtins,
        allowed,
        mode: askApproval ? 'default' : 'dontAsk',
        ...(askApproval ? { permissionPromptTool: 'mcp__agent_team__approval_request' } : {}),
        sandbox: settings.sandbox ?? null,
        panelAccess: context.policy?.access ?? null,
      }),
    });

    let result;
    let sessionId = endpoint.session;
    let assistantModel = null;
    let selectionModel = selectedModel ?? null;
    let _lastAssistantUsage = null;
    let resultEmitted = false;
    const seenAssistant = new Set();
    const toolBlocks = new Map();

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

    await runStreamCliProcess(command, args, {
      workspace: context.workspace,
      signal: context.signal,
      onEvent: rawEvent => emit('raw', { event: rawEvent }),
      onRow(row) {
        if (row.session_id && row.session_id !== sessionId) {
          sessionId = row.session_id;
          emit('session', { sessionId });
        }
        if (row.type === 'stream_event'
          && row.event?.type === 'content_block_delta'
          && row.event?.delta?.type === 'text_delta'
          && typeof row.event.delta.text === 'string') {
          emit('text_delta', {
            delta: row.event.delta.text,
            metadata: {
              requestId: row.uuid ?? null,
              blockIndex: row.event.index ?? null,
            },
          });
        }
        if (row.type === 'stream_event'
          && row.event?.type === 'content_block_delta'
          && row.event?.delta?.type === 'thinking_delta'
          && typeof row.event.delta.thinking === 'string') {
          emit('reasoning_delta', {
            delta: row.event.delta.thinking,
            metadata: {
              requestId: row.uuid ?? null,
              blockIndex: row.event.index ?? null,
            },
          });
        }
        if (row.type === 'stream_event'
          && row.event?.type === 'content_block_start'
          && row.event?.content_block?.type === 'tool_use') {
          const index = row.event.index;
          const block = {
            id: row.event.content_block.id,
            name: row.event.content_block.name,
          };
          toolBlocks.set(index, block);
          emit('tool_call_delta', {
            payload: {
              callId: block.id,
              name: block.name,
              index,
              argumentsDelta: '',
            },
          });
        }
        if (row.type === 'stream_event'
          && row.event?.type === 'content_block_delta'
          && row.event?.delta?.type === 'input_json_delta') {
          const block = toolBlocks.get(row.event.index);
          if (block) {
            emit('tool_call_delta', {
              payload: {
                callId: block.id,
                name: block.name,
                index: row.event.index,
                argumentsDelta: row.event.delta.partial_json ?? '',
              },
            });
          }
        }
        if (row.type === 'system' && row.subtype === 'init' && row.model) {
          selectionModel = row.model;
          emit('model', {
            observation: { phase: 'session', model: row.model, provider: 'claude', source: 'claude.system.init' },
          });
          emit('model_selection', {
            selection: { model: row.model, reasoning_effort: selectedEffort ?? null },
          });
        }
        if (row.type === 'assistant' && row.message?.model && row.message.model !== assistantModel) {
          assistantModel = row.message.model;
          emit('model', {
            observation: { phase: 'assistant', model: assistantModel, provider: 'claude', source: 'claude.assistant.message' },
          });
        }
        if (row.type === 'assistant' && row.message?.usage) {
          const usage = row.message.usage;
          const messageId = row.message.id ?? row.uuid ?? row.message.uuid ?? `${row.message.model ?? 'unknown'}:${usage.input_tokens ?? '?'}:${usage.cache_read_input_tokens ?? '?'}:${usage.cache_creation_input_tokens ?? '?'}`;
          _lastAssistantUsage = usage;
          if (!seenAssistant.has(messageId)) {
            seenAssistant.add(messageId);
            const inputBuckets = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens];
            const inputComplete = inputBuckets.every(value => Number.isFinite(value));
            const inputTotal = inputBuckets.some(value => Number.isFinite(value))
              ? inputBuckets.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
              : undefined;
            emit('telemetry', {
              observation: telemetryObservation({
                source: 'claude.assistant_message_usage',
                scope: 'request',
                aggregation: 'snapshot',
                requestId: messageId,
                usage: {
                  ...(inputTotal !== undefined ? { inputTokensTotal: inputTotal } : {}),
                  ...(Number.isFinite(usage.input_tokens) ? { uncachedInputTokens: usage.input_tokens } : {}),
                  ...(Number.isFinite(usage.cache_read_input_tokens) ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
                  ...(Number.isFinite(usage.cache_creation_input_tokens) ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}),
                  ...(Number.isFinite(usage.output_tokens) ? { outputTokens: usage.output_tokens } : {}),
                },
                quality: { inputTokensTotal: 'derived', uncachedInputTokens: 'host_reported', lastRequestInputTokens: 'derived' },
                formula: {
                  inputTokensTotal: 'input_tokens + cache_read_input_tokens + cache_creation_input_tokens',
                  lastRequestInputTokens: 'input_tokens + cache_read_input_tokens + cache_creation_input_tokens',
                },
                completeness: {
                  inputTokensTotal: inputComplete ? 'complete' : inputTotal !== undefined ? 'partial' : 'unknown',
                  uncachedInputTokens: Number.isFinite(usage.input_tokens) ? 'complete' : 'unknown',
                  cacheReadTokens: Number.isFinite(usage.cache_read_input_tokens) ? 'complete' : 'unknown',
                  cacheWriteTokens: Number.isFinite(usage.cache_creation_input_tokens) ? 'complete' : 'unknown',
                  outputTokens: Number.isFinite(usage.output_tokens) && usage.output_tokens > 0 ? 'complete' : 'partial',
                },
                context: inputTotal !== undefined ? { lastRequestInputTokens: inputTotal } : {},
                contextSource: { lastRequestInputTokens: 'claude.assistant_message_usage' },
              }),
            });
          }
        }
        if (row.type === 'result') {
          result = row;
          if (!resultEmitted) {
            resultEmitted = true;
            const usage = row.usage ?? {};
            const inputBuckets = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens];
            const inputComplete = inputBuckets.every(value => Number.isFinite(value));
            const inputTotal = inputBuckets.some(value => Number.isFinite(value))
              ? inputBuckets.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
              : undefined;
            const outputTokens = Number.isFinite(usage.output_tokens) ? usage.output_tokens : undefined;
            const modelUsages = row.modelUsage ?? {};
            const modelKey = Object.keys(modelUsages).length === 1 ? Object.keys(modelUsages)[0] : (assistantModel && modelUsages[assistantModel] ? assistantModel : Object.keys(modelUsages)[0]);
            const modelInfo = modelKey ? modelUsages[modelKey] : null;
            emit('telemetry', {
              observation: telemetryObservation({
                source: 'claude.result_usage',
                scope: 'turn',
                aggregation: 'delta',
                requestId: row.uuid ?? null,
                usage: {
                  ...(inputTotal !== undefined ? { inputTokensTotal: inputTotal } : {}),
                  ...(Number.isFinite(usage.input_tokens) ? { uncachedInputTokens: usage.input_tokens } : {}),
                  ...(Number.isFinite(usage.cache_read_input_tokens) ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
                  ...(Number.isFinite(usage.cache_creation_input_tokens) ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}),
                  ...(outputTokens !== undefined ? { outputTokens } : {}),
                  ...(inputTotal !== undefined && outputTokens !== undefined ? { totalTokens: inputTotal + outputTokens } : {}),
                },
                quality: {
                  totalTokens: 'derived',
                  inputTokensTotal: 'derived',
                  uncachedInputTokens: 'host_reported',
                  cacheReadTokens: 'host_reported',
                  cacheWriteTokens: 'host_reported',
                  outputTokens: 'host_reported',
                  lastRequestInputTokens: 'derived',
                },
                formula: {
                  totalTokens: 'inputTokensTotal + outputTokens',
                  inputTokensTotal: 'input_tokens + cache_read_input_tokens + cache_creation_input_tokens',
                  lastRequestInputTokens: 'input_tokens + cache_read_input_tokens + cache_creation_input_tokens',
                },
                completeness: {
                  inputTokensTotal: inputComplete ? 'complete' : inputTotal !== undefined ? 'partial' : 'unknown',
                  uncachedInputTokens: Number.isFinite(usage.input_tokens) ? 'complete' : 'unknown',
                  cacheReadTokens: Number.isFinite(usage.cache_read_input_tokens) ? 'complete' : 'unknown',
                  cacheWriteTokens: Number.isFinite(usage.cache_creation_input_tokens) ? 'complete' : 'unknown',
                  outputTokens: outputTokens !== undefined ? 'complete' : 'unknown',
                  totalTokens: inputTotal !== undefined && outputTokens !== undefined ? (inputComplete ? 'complete' : 'partial') : 'unknown',
                  hostTurnWallMs: Number.isFinite(row.duration_ms) ? 'complete' : 'unknown',
                },
                timing: { hostTurnWallMs: Number.isFinite(row.duration_ms) ? row.duration_ms : undefined },
                context: modelInfo ? {
                  lastRequestInputTokens: inputTotal,
                  contextWindowTokens: modelInfo.contextWindow,
                  model: modelKey ? { provider: 'claude', model: modelKey, source: 'claude.result.modelUsage', observedAt: new Date().toISOString() } : null,
                } : undefined,
                contextSource: modelInfo ? {
                  lastRequestInputTokens: 'claude.result_usage',
                  contextWindowTokens: 'claude.model_usage',
                } : {},
                anomalies: row.is_error ? [{ code: 'anomaly', fields: ['outputTokens'], detail: 'Claude 运行报告 is_error；保留已报告部分用量', observedAt: new Date().toISOString(), raw: { is_error: row.is_error } }] : [],
                attempt: { id: String(row.uuid ?? sessionId ?? 'claude-run'), state: row.is_error ? 'failed' : 'succeeded' },
              }),
            });
          }
        }
      },
    });

    if (!result || result.is_error) throw new Error(result?.result || 'Claude 未返回可确认的结果');
    if (result.modelUsage && Object.keys(result.modelUsage).length) {
      emit('model', {
        observation: { phase: 'usage', models: Object.keys(result.modelUsage), provider: 'claude', source: 'claude.result.modelUsage' },
      });
    }
    if (sessionId) {
      const latest = readClaudeSessionMetadata(sessionId, configDirectory).at(-1);
      const previous = verified.get(endpoint.id);
      if (latest && (latest.model !== previous?.model || latest.reasoningEffort !== previous?.reasoningEffort)) {
        emit('model', {
          observation: {
            phase: 'verified',
            model: latest.model,
            reasoningEffort: latest.reasoningEffort,
            provider: 'claude',
            source: 'claude.project_transcript',
          },
        });
        if (selectionModel) {
          emit('model_selection', {
            selection: { model: selectionModel, reasoning_effort: latest.reasoningEffort ?? null },
          });
        }
        verified.set(endpoint.id, latest);
      }
    }
    emit('accepted');
    return result.result ?? '';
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
      const initialized = await initializeClaude(command, { configDirectory, ...options });
      if (!Array.isArray(initialized.models) || !initialized.models.length) throw new Error('Claude 未提供模型目录，请检查宿主版本与配置');
      const models = initialized.models.map(item => ({
        id: item.value,
        label: item.displayName ?? item.value,
        description: item.description,
        reasoningEfforts: item.supportedEffortLevels ?? [],
        ...(reasoningEffort ? { defaultReasoningEffort: reasoningEffort } : {}),
        isDefault: item.value === (model ?? 'default'),
      }));
      return modelCatalog({
        host: 'claude',
        source: 'claude.control.initialize',
        models,
        defaultModel: models.find(item => item.isDefault)?.id ?? null,
      });
    },
    telemetryCapabilities: claudeCapabilities(),
    executionCapabilities({ mode, allowShell, allowBrowser }) {
      const report = memberExecutionCapabilities(CLAUDE_TRAITS, { mode, allowShell });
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
        ...approvalToolCapability({ supported: true }),
      };
    },
    approvalSupported: true,
    approvalReason: null,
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

export const claudeDriver = Object.freeze({
  id: 'claude',
  displayName: 'Claude Code',
  factory: createClaudeHost,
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
  traits: CLAUDE_TRAITS,
  approvalSupported: true,
  approvalReason: null,
  runtimeCapabilitySpec: CLAUDE_RUNTIME_CAPABILITY_SPEC,
  telemetryCapabilities: claudeCapabilities,
  desktopConversationIdentity: 'app',
  wake: {
    id: 'claude-cli-resume',
    fingerprint({ command, threadId, mcpConfig }) {
      return claudeWakeFingerprint({ command, threadId, mcpConfig });
    },
    wake(args) {
      return wakeClaudeSession(args);
    },
  },
  skill: { mode: 'copy', dir: home => join(home ?? homedir(), '.claude', 'skills', 'agent-team') },
  discoverControllerSession(env) {
    const session = env.CLAUDE_SESSION_ID?.trim();
    return session ? { session, clearExistingSession: false } : null;
  },
});
