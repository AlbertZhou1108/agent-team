import { version } from '../../version.mjs';
import { spawnHost as spawn, stopHost } from '../../host-runtime/subprocess.mjs';
import { createCliLifecycle } from '../../host-runtime/lifecycle.mjs';
import { connectionProbe, probeCodex } from '../../host-runtime/probe.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createInterface } from 'node:readline';
import { executionPolicy, codexPolicyConfig, codexSandboxConfig, policyObservation, attachmentManifest, panelAttachmentsAllowed } from '../../hosts/policies.mjs';
import { worktreeGitWritableRoots } from '../../hosts/worktree.mjs';
import { ATTACHMENT_IMAGE_TYPES } from '../../attachments.mjs';
import { modelCatalog } from '../../hosts/catalog.mjs';
import { telemetryObservation } from '../../observation.mjs';
import { capability, capabilities, executionConditions, tokenConditions } from '../../capability-contract.mjs';
import { memberExecutionCapabilities, browserToolCapability, approvalToolCapability } from '../../hosts/execution.mjs';

/** 项目操作依赖沙箱命令；只读策略下仍保留只读沙箱 shell。 */
export const CODEX_TRAITS = Object.freeze({
  requiresShellForProject: true,
  readOnlyKeepsShell: true,
});

function sameSessionConfiguration(previous, signature) {
  try {
    // JSON object order is not a tool or policy change. Tool order is also immaterial.
    const before = JSON.parse(previous);
    const after = JSON.parse(signature);
    return isDeepStrictEqual(before.config, after.config)
      && Array.isArray(before.tools)
      && isDeepStrictEqual([...before.tools].sort(), [...after.tools].sort());
  } catch { return false; }
}

// turn/start 输入:正文保持用户原文;文本走受控内部文件清单(模型用文件工具读取),
// PNG/JPEG 附加原生 localImage;清单与图片只进宿主调用输入,不回写消息正文。
export function codexTurnInput(prompt, attachments = []) {
  const list = Array.isArray(attachments) ? attachments : [];
  const images = list.filter(item => Object.hasOwn(ATTACHMENT_IMAGE_TYPES, item.mediaType)).map(item => ({ type: 'localImage', path: item.path }));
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
  const lifecycle = createCliLifecycle('codex', command, value => { command = value; });
  let child, init, nextId = 0, stderr = '', serverNames = [], forceStopping = false;
  const pending = new Map(), active = new Map(), ended = new Map(), waits = new Map();
  const usageBaselines = new Map(), turnBaselines = new Map(), emittedTurns = new Set();
  const send = value => {
    if (child?.stdin?.writable) child.stdin.write(JSON.stringify(value) + '\n');
  };
  const fail = (error, { force = forceStopping } = {}) => {
    const failure = force
      ? Object.assign(new Error('Codex 回合已强制停止'), { aborted: true, forceStopped: true })
      : Object.assign(error, { runtimeUnknown: true });
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    pending.clear();
    for (const entry of waits.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    waits.clear();
    ended.clear();
    child = null; init = null;
    if (force) stderr = '';
  };
  function request(method, params, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error(`Codex ${method} 超时，宿主执行状态待核实`), { runtimeUnknown: true })); }, timeout);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }
  async function receive(row) {
    if ('id' in row && !row.method) {
      const entry = pending.get(row.id);
      if (entry) { clearTimeout(entry.timer); pending.delete(row.id); row.error ? entry.reject(new Error(row.error.message)) : entry.resolve(row.result); }
      return;
    }
    // 正常情况下按事件里的 threadId 找上下文;若引擎偶尔漏带/写错 threadId,
    // 且当前只有一个活跃回合,退回该回合——避免"回合完成但文本丢失"。
    const context = resolveEventContext(active, row.params?.threadId);
    // 诊断:记录本次回合收到的事件方法序列(限量),文本为空时据此定位。
    if (context) {
      context.events ??= [];
      if (context.events.length < 200) context.events.push(row.method);
    }
    context?.onEvent(row);
    if (context?.onTelemetry) {
      if (row.method === 'thread/tokenUsage/updated') {
        const usage = row.params?.tokenUsage;
        const nativeTurnId = row.params?.turnId;
        const threadId = row.params?.threadId;
        const total = usage?.total;
        if (context.currentNativeTurnId && nativeTurnId && String(nativeTurnId) !== String(context.currentNativeTurnId)) {
          context.onTelemetry?.(telemetryObservation({
            source: 'codex.thread_token_usage', scope: 'turn', aggregation: 'delta', nativeTurnId,
            requestId: 'restored-old-turn',
            anomalies: [{ code: 'overlapping_sources', fields: ['inputTokensTotal', 'outputTokens', 'totalTokens'], detail: '恢复会话收到旧回合累计通知；已路由到原回合且未覆盖其既有回合用量', observedAt: new Date().toISOString(), raw: { nativeTurnId, currentNativeTurnId: context.currentNativeTurnId } }],
            attempt: { id: String(nativeTurnId), state: 'unknown' },
          }));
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
                context.onTelemetry?.(telemetryObservation({
                  source: 'codex.thread_token_usage', scope: 'turn', aggregation: 'delta', nativeTurnId,
                  anomalies: [{ code: 'count_regression', fields: Object.keys(delta), detail: 'Codex 累计计数回退，未生成回合用量', observedAt: new Date().toISOString(), raw: { baseline, total } }],
                  attempt: { id: String(nativeTurnId ?? threadId), state: 'unknown' },
                }));
              } else if (!emittedTurns.has(turnKey) || Object.values(delta).some(value => value !== 0)) {
                context.onTelemetry?.(telemetryObservation({
                  source: 'codex.thread_token_usage', scope: 'turn', aggregation: 'delta', nativeTurnId,
                  usage: {
                    ...delta,
                    uncachedInputTokens: delta.inputTokensTotal - delta.cacheReadTokens - delta.cacheWriteTokens,
                  },
                  quality: { uncachedInputTokens: 'derived' },
                  formula: { uncachedInputTokens: 'inputTokensTotal - cacheReadTokens - cacheWriteTokens' },
                  completeness: {
                    inputTokensTotal: 'complete', uncachedInputTokens: 'complete', cacheReadTokens: 'complete',
                    cacheWriteTokens: 'complete', outputTokens: 'complete', totalTokens: 'complete',
                  },
                  attempt: { id: String(nativeTurnId ?? threadId), state: 'succeeded' },
                }));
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
          context.onTelemetry?.(telemetryObservation({
            source: 'codex.token_usage', scope: 'request', aggregation: 'snapshot', nativeTurnId,
            context: {
              lastRequestInputTokens: usage.last?.inputTokens,
              contextWindowTokens: usage.modelContextWindow,
              model: context.telemetryModel ?? null,
            },
            completeness: { lastRequestInputTokens: 'complete', contextWindowTokens: 'complete' },
          }));
        }
      }
      if (row.method === 'turn/completed') {
        const turn = row.params?.turn;
        if (turn) {
          context.onTelemetry?.(telemetryObservation({
            source: 'codex.turn_completed', scope: 'turn', aggregation: 'delta', nativeTurnId: turn.id,
            timing: { hostTurnWallMs: turn.durationMs },
            completeness: { hostTurnWallMs: Number.isFinite(turn.durationMs) ? 'complete' : 'unknown' },
            attempt: { id: String(turn.id), state: turn.status === 'completed' ? 'succeeded' : 'failed' },
          }));
        }
      }
    }
    if ('id' in row && row.method) {
      if (!context) return send({ id: row.id, error: { code: -32601, message: 'Unowned or unsupported request' } });
      if (row.method === 'item/commandExecution/requestApproval' || row.method === 'execCommandApproval') {
        const rawCmd = row.params?.command;
        const parsedCmd = Array.isArray(row.params?.parsedCmd) ? row.params.parsedCmd.map(item => item?.cmd).filter(Boolean).join(' ') : '';
        const command = Array.isArray(rawCmd) ? rawCmd.join(' ') : String(rawCmd ?? parsedCmd ?? '');
        try {
          const verdict = context.onApprovalRequest
            ? await context.onApprovalRequest({
              callId: String(row.params?.itemId ?? row.params?.callId ?? row.id),
              toolKind: 'shell',
              toolName: 'commandExecution',
              summary: command || '执行 Shell 命令',
              command,
              detail: {
                command,
                cwd: row.params?.cwd ?? context.workspace,
                reason: row.params?.reason ?? null,
              },
            })
            : { allow: true };
          send({ id: row.id, result: { decision: verdict?.allow ? 'accept' : 'decline' } });
        } catch {
          send({ id: row.id, result: { decision: 'decline' } });
        }
        return;
      }
      if (row.method === 'item/fileChange/requestApproval' || row.method === 'applyPatchApproval') {
        const rawChanges = Array.isArray(row.params?.changes)
          ? row.params.changes
          : context.startedItems?.get(String(row.params?.itemId ?? ''))?.changes;
        const changePaths = Array.isArray(rawChanges)
          ? rawChanges.map(item => item?.path).filter(p => typeof p === 'string' && p.trim())
          : [];
        const filePath = row.params?.filePath ?? row.params?.path ?? changePaths[0] ?? null;
        const filePaths = changePaths.length ? changePaths : (filePath ? [filePath] : []);
        try {
          const verdict = context.onApprovalRequest
            ? await context.onApprovalRequest({
              callId: String(row.params?.itemId ?? row.params?.callId ?? row.id),
              toolKind: 'file_write',
              toolName: 'fileChange',
              summary: filePaths.length > 1 ? `修改 ${filePaths.length} 个文件（${filePath} 等）` : filePath ? `修改文件 ${filePath}` : '修改工作区文件',
              filePath,
              filePaths,
              detail: {
                filePath,
                filePaths,
                changes: rawChanges ?? null,
                reason: row.params?.reason ?? null,
              },
            })
            : { allow: true };
          send({ id: row.id, result: { decision: verdict?.allow ? 'accept' : 'decline' } });
        } catch {
          send({ id: row.id, result: { decision: 'decline' } });
        }
        return;
      }
      if (row.method !== 'item/tool/call') return send({ id: row.id, error: { code: -32601, message: 'Unowned or unsupported request' } });
      const name = row.params.tool;
      if (!name.startsWith('agent_team_')) return send({ id: row.id, error: { code: -32601, message: 'Unowned tool' } });
      try { const value = await context.onTool(name.slice(11), row.params.arguments, { nativeCallId: row.params.callId }); send({ id: row.id, result: { contentItems: [{ type: 'inputText', text: JSON.stringify(value) }], success: true } }); }
      catch (error) { send({ id: row.id, result: { contentItems: [{ type: 'inputText', text: error.message }], success: false } }); }
    }
    if (row.method === 'item/started' && row.params?.item?.id && context) {
      context.startedItems ??= new Map();
      context.startedItems.set(String(row.params.item.id), row.params.item);
    }
    if (row.method === 'item/started' && row.params.item?.type === 'collabAgentToolCall' && context) {
      const turnId = row.params.turnId;
      const error = new Error('Codex 原生子 Agent/协同工具不属于团队回合，已请求中断；请只结束当前回合，由框架投递下一条消息');
      context.violation ??= error;
      const waiter = waits.get(turnId);
      if (waiter) { clearTimeout(waiter.timer); waits.delete(turnId); waiter.reject(error); }
      request('turn/interrupt', { threadId: row.params.threadId, turnId }, 10000).catch(() => {});
    }
    if (
      row.method === 'item/started'
      && row.params.item?.type === 'dynamicToolCall'
      && row.params.item.tool?.startsWith('agent_team_')
      && context
    ) {
      context.onToolCallDelta?.({
        callId: row.params.item.id,
        name: row.params.item.tool.slice(11),
        argumentsDelta: JSON.stringify(row.params.item.arguments ?? {}),
        complete: true,
      });
    }
    if (row.method === 'item/completed' && row.params.item?.type === 'agentMessage' && context) context.text = row.params.item.text ?? '';
    if (row.method === 'item/agentMessage/delta' && context && typeof row.params?.delta === 'string') {
      // 同时累积一份流式文本:item/completed 偶尔缺失时用它兜底。
      context.streamed = (context.streamed ?? '') + row.params.delta;
      context.onTextDelta?.(row.params.delta, {
        itemId: row.params.itemId ?? null,
        nativeTurnId: row.params.turnId ?? null,
      });
    }
    if (row.method === 'item/reasoning/textDelta' && context && typeof row.params?.delta === 'string') {
      context.onReasoningDelta?.(row.params.delta, {
        itemId: row.params.itemId ?? null,
        nativeTurnId: row.params.turnId ?? null,
      });
    }
    if (row.method === 'turn/completed') {
      const turn = row.params.turn;
      const waiter = waits.get(turn.id);
      if (waiter) { clearTimeout(waiter.timer); waits.delete(turn.id); waiter.resolve(turn); }
      else ended.set(turn.id, turn);
    }
  }
  async function ready() {
    if (init) return init;
    init = (async () => {
      // env 允许宿主规格注入引擎环境(如桌面引擎的 CODEX_HOME=框架私有目录),
      // 与进程自身环境合并,宿主认证与账号仍由引擎自己管理。
      const spawned = spawn(command, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
      child = spawned;
      spawned.stdin.on('error', () => {});
      spawned.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-2000); });
      spawned.on('error', error => { if (child === spawned) fail(error); });
      spawned.on('exit', (code, signal) => { if (child === spawned) fail(new Error(`Codex app-server 退出 (${code ?? signal})：${stderr}`)); });
      createInterface({ input: spawned.stdout }).on('line', line => {
        if (child !== spawned) return;
        try { const row = JSON.parse(line); receive(row).catch(error => { if (child === spawned) fail(error); }); }
        catch { /* Non-protocol stdout is ignored; protocol requests still time out honestly. */ }
      });
      await request('initialize', { clientInfo: { name: 'agent-team', version }, capabilities: { experimentalApi: true } });
      send({ method: 'initialized' });
      const configuration = await request('config/read', { includeLayers: false });
      serverNames = Object.keys(configuration.config?.mcp_servers ?? {});
    })();
    return init;
  }
  return {
    ...lifecycle,
    ...connectionProbe(lifecycle, signal => probeCodex(command, { signal })),
    sessionKey({ policy }) { return policy.domain ?? (policy.mode === 'communication' ? 'communication' : 'project'); },
    async listModels() {
      await ready();
      const models = [];
      let cursor = null;
      do {
        const page = await request('model/list', { cursor, includeHidden: false, limit: 100 });
        // 上游真实字段集（codex-cli 0.158.0 app-server model/list 实测）：条目含
        // inputModalities 与 supportedReasoningEfforts（含 description），但不含
        // contextWindow；未证实的字段不映射，避免虚构上下文能力。
        models.push(...(page.data ?? []).map(model => ({
          id: model.id ?? model.model,
          label: model.displayName ?? model.id ?? model.model,
          description: model.description,
          inputModalities: model.inputModalities,
          reasoningEfforts: (model.supportedReasoningEfforts ?? []).map(effort => ({
            id: effort.reasoningEffort,
            label: effort.reasoningEffort,
            description: effort.description,
          })),
          defaultReasoningEffort: model.defaultReasoningEffort,
          isDefault: model.isDefault === true,
        })));
        cursor = page.nextCursor ?? null;
      } while (cursor);
      const preferred = models.find(model => model.isDefault) ?? models[0];
      return modelCatalog({ host: 'codex', source: 'codex.model/list', models, defaultModel: preferred?.id ?? null });
    },
    supportsPolicy({ policy }) {
      return policy.mode === 'communication' || policy.allowShell
        ? { supported: true }
        : { supported: false, reason: '当前 Codex 项目模式没有独立文件编辑工具，需要群策略允许沙箱命令' };
    },
    executionCapabilities({ mode, allowShell, allowBrowser }) {
      const report = memberExecutionCapabilities(CODEX_TRAITS, { mode, allowShell });
      // Codex 具备原生 browser_use/computer_use 开关：获授权且非通信策略时才报告可用。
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
    async run(context) {
      await ready();
      const { endpoint, prompt, instructions, onSession, onAccepted, signal } = context;
      const selectedModel = context.modelSelection?.model ?? model;
      const selectedEffort = context.modelSelection?.reasoning_effort ?? reasoningEffort;
      if (signal.aborted) throw new Error('回合已中断');
      const policy = executionPolicy(context);
      if (policy.mode !== 'communication' && !policy.allowShell) throw new Error('Codex项目操作需要允许沙箱命令；请调整群策略或成员安排');
      // 附件能力边界:communication 投递不接收附件;不可用附件已在执行前由附件模块拒绝。
      if ((context.attachments ?? []).length && !panelAttachmentsAllowed(context.policy)) {
        throw new Error('当前会话模式不支持附件输入');
      }
      const extraWritableRoots = policy.mode === 'workspace-write' ? worktreeGitWritableRoots(context.workspace) : [];
      const { sandbox, turnSandboxPolicy } = codexSandboxConfig(policy, context.workspace, extraWritableRoots);
      // 模型与思考强度走 turn/start 的逐回合覆盖（协议语义：对本回合及后续回合生效），
      // 不进 config/签名：会话中途调整配置不再要求 reset-session。
      const config = codexPolicyConfig(policy, serverNames);
      const signature = JSON.stringify({ config, tools: context.tools.map(t => t.name) });
      if (endpoint.session && !sameSessionConfiguration(context.previousPolicy?.signature, signature)) throw new Error('Codex会话工具配置已变更或尚未验证；请由用户reset-session后重新建立，不会静默切换会话');
      const approvalPolicy = policy.mode !== 'communication' && policy.approvalMode === 'ask' ? 'untrusted' : 'never';
      const options = {
        cwd: context.workspace, approvalPolicy, sandbox, developerInstructions: instructions,
        ...(selectedModel ? { model: selectedModel } : {}),
        config,
      };
      const turnOverrides = {
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      };
      if (selectedModel || selectedEffort) context.onModel({ phase: 'requested', model: selectedModel ?? null, reasoningEffort: selectedEffort ?? null, source: context.modelSelection ? 'member.selection' : 'adapter.config' });
      const result = endpoint.session
        ? await request('thread/resume', { threadId: endpoint.session, ...options })
        : await request('thread/start', { ...options, dynamicTools: context.tools.map(tool => ({ type: 'function', name: `agent_team_${tool.name}`, description: tool.description, inputSchema: tool.inputSchema })) });
      const thread = result.thread.id;
      context.onPolicy?.({ ...policyObservation('codex', policy, { config, turnSandbox: turnSandboxPolicy.type, tools: context.tools.map(t => t.name) }), signature });
      context.onModel({
        phase: 'session', model: result.model, provider: result.modelProvider, reasoningEffort: result.reasoningEffort,
        source: endpoint.session ? 'codex.thread_resume' : 'codex.thread_start',
      });
      if (result.model) {
        context.onSelection?.({
          model: result.model,
          reasoning_effort: result.reasoningEffort ?? null,
        });
      }
      onSession(thread);
      const live = { ...context, text: '', streamed: '', telemetryModel: result.model ? { provider: result.modelProvider ?? null, model: result.model, source: endpoint.session ? 'codex.thread_resume' : 'codex.thread_start', observedAt: new Date().toISOString() } : null };
      if (!usageBaselines.has(thread)) usageBaselines.set(thread, endpoint.session ? null : { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalTokens: 0 });
      active.set(thread, live);
      let turn;
      const interrupt = () => { if (turn) request('turn/interrupt', { threadId: thread, turnId: turn.id }, 10000).catch(() => {}); };
      signal.addEventListener('abort', interrupt, { once: true });
      try {
        if (signal.aborted) throw new Error('回合已中断');
        turn = (await request('turn/start', { threadId: thread, input: codexTurnInput(prompt, context.attachments), approvalPolicy, sandboxPolicy: turnSandboxPolicy, ...turnOverrides })).turn;
        context.onNativeTurn(turn.id);
        live.currentNativeTurnId = turn.id;
        onAccepted();
        if (signal.aborted) interrupt();
        if (live.violation) throw live.violation;
        const complete = ended.get(turn.id) ?? await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { waits.delete(turn.id); interrupt(); reject(Object.assign(new Error('Codex 回合超过 15 分钟，已请求中断，停止结果待核实'), { runtimeUnknown: true })); }, 900000);
          waits.set(turn.id, { resolve, reject, timer });
        });
        ended.delete(turn.id);
        if (complete.status !== 'completed') throw new Error(complete.error?.message ?? `Codex 回合 ${complete.status}`);
        // item/completed 未到达时用流式累积兜底,避免回合完成但文本为空。
        const text = turnText(live);
        if (!text.trim()) {
          // 静默返回空会让成员「回合完成却像没理人」,明确失败并带上事件序列。
          const events = (live.events ?? []).join(', ') || '无事件';
          throw new Error(`Codex 回合完成但没有返回文本（收到 ${live.events?.length ?? 0} 条事件：${events.slice(0, 400)}）`);
        }
        return text;
      } finally { signal.removeEventListener('abort', interrupt); active.delete(thread); }
    },
    async forceStop() {
      const target = child;
      if (!target) return;
      forceStopping = true;
      try {
        await stopHost(target);
        if (child === target) {
          fail(new Error('Codex 回合已强制停止'), { force: true });
        }
      } finally {
        forceStopping = false;
      }
    },
    async close() {
      await stopHost(child);
    },
  };
}
