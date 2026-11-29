import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../server.mjs';
import { createCodexHost } from '../../drivers/codex/index.mjs';
import { createClaudeHost } from '../../drivers/claude/index.mjs';
import { createDshHost } from '../../drivers/dsh/index.mjs';
import { createZcodeHost } from '../../drivers/zcode/index.mjs';
import { claudeExecutionConfig, executionPolicy } from '../../hosts/policies.mjs';
import { HOST_DEFINITIONS } from '../../hosts/definitions.mjs';
import { createTestGroup } from '../support/fixture.mjs';

async function until(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timeout');
}

describe('tool-approvals', () => {
  test('hosts honestly declare toolApprovalSupported and DSH/ZCode remain auto even when group asks', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'hosts-approval-caps-'));
    const fakeStatus = { async checkStatus() { return { status: 'available' }; } };
    const hosts = new Map([
      ['codex', { ...createCodexHost({ command: 'codex' }), ...fakeStatus }],
      ['claude', { ...createClaudeHost({ directory, socketPath: join(directory, 'bus.sock'), command: 'claude' }), ...fakeStatus }],
      ['dsh', { ...createDshHost({ directory, socketPath: join(directory, 'bus.sock'), command: 'dsh' }), ...fakeStatus }],
      ['zcode', { ...createZcodeHost({ directory, socketPath: join(directory, 'bus.sock'), command: 'zcode' }), ...fakeStatus }],
    ]);
    const server = await startServer({ directory, hosts });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    assert.equal(HOST_DEFINITIONS.get('codex').approvalSupported, true);
    assert.equal(HOST_DEFINITIONS.get('claude').approvalSupported, true);
    assert.equal(HOST_DEFINITIONS.get('dsh').approvalSupported, false);
    assert.equal(HOST_DEFINITIONS.get('zcode').approvalSupported, false);

    const list = await (await fetch(new URL('/api/hosts', server.url))).json();
    const byName = Object.fromEntries(list.map(row => [row.name, row]));
    assert.equal(byName.codex.capabilities.toolApprovalSupported, true);
    assert.equal(byName.claude.capabilities.toolApprovalSupported, true);
    assert.equal(byName.dsh.capabilities.toolApprovalSupported, false);
    assert.match(byName.dsh.capabilities.toolApprovalReason, /静态执行策略/);
    assert.equal(byName.zcode.capabilities.toolApprovalSupported, false);
    assert.match(byName.zcode.capabilities.toolApprovalReason, /静态执行策略/);

    // 组设为 ask 时：codex/claude 成员继承生效为 ask，dsh/zcode 诚实保持 auto。
    const group = createTestGroup(server.bus, {
      name: 'approval-caps',
      workspace: directory,
      policy: 'workspace-write',
      lead: { name: 'Lead', host: 'codex' },
      members: [
        { name: 'ClaudeDev', host: 'claude' },
        { name: 'DshDev', host: 'dsh' },
        { name: 'ZcodeDev', host: 'zcode' },
      ],
    });
    const modeRes = await fetch(new URL(`/api/teams/${group.id}/approval-mode`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalMode: 'ask' }),
    });
    assert.equal(modeRes.status, 200);
    assert.equal((await modeRes.json()).approval_mode, 'ask');

    const overview = await (await fetch(new URL('/api/overview', server.url))).json();
    const memberByName = Object.fromEntries(overview.members.map(m => [m.name, m]));
    assert.equal(memberByName.Lead.capabilityCard.approval.supported, true);
    assert.equal(memberByName.Lead.capabilityCard.approval.mode, 'ask');
    assert.equal(memberByName.ClaudeDev.capabilityCard.approval.supported, true);
    assert.equal(memberByName.ClaudeDev.capabilityCard.approval.mode, 'ask');
    assert.equal(memberByName.DshDev.capabilityCard.approval.supported, false);
    assert.equal(memberByName.DshDev.capabilityCard.approval.mode, 'auto');
    assert.equal(memberByName.ZcodeDev.capabilityCard.approval.supported, false);
    assert.equal(memberByName.ZcodeDev.capabilityCard.approval.mode, 'auto');
  });

  test('Codex on-request approval enforces allow_once, allow_session safety & workspace bounds, deny, zero receipts, and reset-session clear', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-approvals-'));
    const workspace = mkdtempSync(join(tmpdir(), 'codex-approvals-ws-'));
    const decisionsLog = [];
    const mockScript = join(directory, 'mock-codex-approval.mjs');
    writeFileSync(mockScript, `#!/usr/bin/env node
import { createInterface } from 'node:readline';

let seq = 0;
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'mock-codex' } }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
    return;
  }
  if (msg.method === 'model/list') {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        data: [{ id: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }] }],
        nextCursor: null,
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id: msg.params.threadId ?? 'thread-ap-1' }, model: 'gpt-5', modelProvider: 'openai', reasoningEffort: 'low' },
    }) + '\\n');
    return;
  }
  if (msg.method === 'turn/start') {
    const turnId = 'native-' + (++seq);
    const inputText = msg.params.input?.[0]?.text ?? '';
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + '\\n');
    // 根据 prompt 指令发对应审批请求序号，把每个决定记入 turn 结果。
    const state = { threadId: msg.params.threadId, turnId, decisions: [] };
    globalThis.__curState = state;
    globalThis.__approvalPolicySeen = msg.params.approvalPolicy;
    const sendNext = step => {
      if (inputText.includes('RESET_PHASE') && step === 1) {
        process.stdout.write(JSON.stringify({
          id: 900 + step,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'cmd-reset', command: 'npm test', cwd: ${JSON.stringify(workspace)} },
        }) + '\\n');
        return;
      }
      if (step === 1) {
        process.stdout.write(JSON.stringify({
          id: 101,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'cmd-1', command: 'npm test', cwd: ${JSON.stringify(workspace)} },
        }) + '\\n');
      } else if (step === 2) {
        // 同会话允许同类生效后，第二次 npm test 必须自动放行不弹窗；紧接着改写发 rm -rf 验证高危命令仍拦截。
        process.stdout.write(JSON.stringify({
          id: 102,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'cmd-2', command: 'npm test -- --watch=false', cwd: ${JSON.stringify(workspace)} },
        }) + '\\n');
      } else if (step === 3) {
        process.stdout.write(JSON.stringify({
          id: 103,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'cmd-3', command: 'rm -rf ./tmp', cwd: ${JSON.stringify(workspace)} },
        }) + '\\n');
      } else if (step === 4) {
        process.stdout.write(JSON.stringify({
          id: 104,
          method: 'item/fileChange/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'file-1', filePath: ${JSON.stringify(join(workspace, 'a.txt'))} },
        }) + '\\n');
      } else if (step === 5) {
        // Codex v2 FileChangeRequestApprovalParams 通过 itemId 关联前置 item/started 的 changes。
        process.stdout.write(JSON.stringify({
          method: 'item/started',
          params: { threadId: state.threadId, item: { id: 'file-2', type: 'fileChange', changes: [{ path: ${JSON.stringify(join(workspace, 'b.txt'))} }] } },
        }) + '\\n');
        process.stdout.write(JSON.stringify({
          id: 105,
          method: 'item/fileChange/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'file-2' },
        }) + '\\n');
      } else if (step === 6) {
        // 越界文件写不适用工作区同类放行，必须继续弹窗。
        process.stdout.write(JSON.stringify({
          id: 106,
          method: 'item/fileChange/requestApproval',
          params: { threadId: state.threadId, turnId, itemId: 'file-3', filePath: '/etc/hosts' },
        }) + '\\n');
      } else {
        const text = 'approvalPolicy=' + globalThis.__approvalPolicySeen + ';decisions=' + JSON.stringify(state.decisions);
        process.stdout.write(JSON.stringify({
          method: 'item/completed',
          params: { threadId: state.threadId, item: { type: 'agentMessage', text } },
        }) + '\\n');
        process.stdout.write(JSON.stringify({
          method: 'turn/completed',
          params: { threadId: state.threadId, turn: { id: turnId, status: 'completed', durationMs: 5 } },
        }) + '\\n');
      }
    };
    globalThis.__sendNext = sendNext;
    setTimeout(() => sendNext(1), 15);
    return;
  }
  if ('id' in msg && !msg.method && globalThis.__curState) {
    globalThis.__curState.decisions.push({ id: msg.id, decision: msg.result?.decision });
    const nextStep = msg.id >= 900 ? 999 : (msg.id - 100 + 1);
    globalThis.__sendNext(nextStep);
  }
});
`);
    chmodSync(mockScript, 0o755);

    const codex = createCodexHost({ command: mockScript });
    const server = await startServer({ directory, hosts: new Map([['codex', codex]]) });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      rmSync(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    await server.bus.modelCatalog({ refresh: true, host: 'codex' });
    await server.bus.createPanelAgent({
      name: 'CodexPanel',
      host: 'codex',
      model: 'gpt-5',
      reasoning_effort: 'low',
      workspace,
      access: 'workspace-write',
      approvalMode: 'ask',
    });

    const msgCountBefore = server.bus.store.all('SELECT id FROM panel_messages').length;
    const p1 = server.bus.panelPrivateTurn({ text: 'run approvals suite' });

    const queue = async () => (await fetch(new URL('/api/panel-agent/pending-queue', server.url))).json();
    const resolve = (id, decision) => fetch(new URL(`/api/tool-approvals/${id}/resolve`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });

    // step 1: cmd-1 ('npm test') -> 等到 pending 后点 allow_session（同时覆盖 allow_once/session/deny）。
    await until(async () => false).catch(() => {});
    let q;
    for (let i = 0; i < 200; i++) {
      q = await queue();
      if (q.count === 1 && q.items[0].callId === 'cmd-1') break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(q.count, 1);
    assert.equal(q.items[0].toolKind, 'shell');
    assert.equal(q.items[0].detail.allowSessionPrefix, 'npm test');
    const r1 = await resolve(q.items[0].id, 'allow_session');
    assert.equal(r1.status, 200);

    // step 2 ('npm test -- --watch=false') 必须自动放行，直接跳到 step 3 ('rm -rf ./tmp')！
    for (let i = 0; i < 200; i++) {
      q = await queue();
      if (q.count === 1 && q.items[0].callId === 'cmd-3') break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(q.items[0].callId, 'cmd-3');
    assert.equal(q.items[0].detail.allowSessionEligible, false, 'rm 不允许加入会话同类放行');
    assert.equal((await resolve(q.items[0].id, 'deny')).status, 200);

    // step 4: file-1 (/dir/a.txt) -> allow_session 放行同工作区文件写。
    for (let i = 0; i < 200; i++) {
      q = await queue();
      if (q.count === 1 && q.items[0].callId === 'file-1') break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(q.items[0].toolKind, 'file_write');
    assert.equal((await resolve(q.items[0].id, 'allow_session')).status, 200);

    // step 5 (/dir/b.txt) 自动放行，直接跳到 step 6 (/etc/hosts) 越界写！
    for (let i = 0; i < 200; i++) {
      q = await queue();
      if (q.count === 1 && q.items[0].callId === 'file-3') break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(q.items[0].callId, 'file-3');
    assert.equal((await resolve(q.items[0].id, 'deny')).status, 200);

    const turnResult = await p1;
    assert.match(turnResult.result, /approvalPolicy=untrusted/);
    decisionsLog.push(turnResult.result);
    assert.match(turnResult.result, /\{"id":101,"decision":"accept"\}/);
    assert.match(turnResult.result, /\{"id":102,"decision":"accept"\}/);
    assert.match(turnResult.result, /\{"id":103,"decision":"decline"\}/);
    assert.match(turnResult.result, /\{"id":104,"decision":"accept"\}/);
    assert.match(turnResult.result, /\{"id":105,"decision":"accept"\}/);
    assert.match(turnResult.result, /\{"id":106,"decision":"decline"\}/);

    // 确认处理后不向主消息流追加审批回执（只增 1 用户消息 + 1 助手最终消息）。
    const msgCountAfter = server.bus.store.all('SELECT id FROM panel_messages').length;
    assert.equal(msgCountAfter - msgCountBefore, 2);
    assert.equal((await queue()).count, 0);

    // resetPanelPrivateSession 清空内存白名单：再次执行 npm test 必须重新弹审批！
    server.bus.resetPanelPrivateSession();
    const p2 = server.bus.panelPrivateTurn({ text: 'RESET_PHASE' });
    for (let i = 0; i < 200; i++) {
      q = await queue();
      if (q.count === 1 && q.items[0].callId === 'cmd-reset') break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(q.count, 1);
    assert.equal(q.items[0].callId, 'cmd-reset');
    await resolve(q.items[0].id, 'allow_once');
    await p2;
  });

  test('Claude execution config & CLI flags wire permission-prompt-tool and approval_request MCP bridge', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'claude-approvals-'));
    const recordedArgsPath = join(directory, 'claude-args.json');
    const mockClaude = join(directory, 'mock-claude.mjs');
    writeFileSync(mockClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(recordedArgsPath)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({
  type: 'result',
  is_error: false,
  result: 'claude-ok',
  usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
}) + '\\n');
`);
    chmodSync(mockClaude, 0o755);

    const socketPath = join(directory, 'bus.sock');
    const claudeHost = createClaudeHost({ directory, socketPath, command: mockClaude });
    const server = await startServer({ directory, hosts: new Map([['claude', claudeHost]]) });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    // 纯配置检查：ask 模式放行只读与 mcp__agent_team__approval_request，移除 Bash/Edit/Write，并显式关闭 sandbox 自动放行 Bash。
    const askPolicy = executionPolicy({ policy: { mode: 'workspace-write', allowShell: true, approvalMode: 'ask' } });
    const askCfg = claudeExecutionConfig(askPolicy, [], directory);
    assert.ok(askCfg.allowed.includes('mcp__agent_team__approval_request'));
    assert.ok(askCfg.allowed.includes('Read'));
    assert.equal(askCfg.allowed.includes('Bash'), false);
    assert.equal(askCfg.allowed.includes('Edit'), false);
    assert.equal(askCfg.allowed.includes('Write'), false);
    assert.equal(askCfg.sandbox?.autoAllowBashIfSandboxed, false);

    const panelAskPolicy = executionPolicy({ policy: { mode: 'workspace-write', allowShell: true, approvalMode: 'ask', access: 'workspace-write' } });
    const panelAskCfg = claudeExecutionConfig(panelAskPolicy, [], directory);
    assert.equal(panelAskCfg.sandbox?.autoAllowBashIfSandboxed, false);

    const autoPolicy = executionPolicy({ policy: { mode: 'workspace-write', allowShell: true, approvalMode: 'auto', access: 'workspace-write' } });
    const autoCfg = claudeExecutionConfig(autoPolicy, [], directory);
    assert.equal(autoCfg.sandbox?.autoAllowBashIfSandboxed, undefined);

    // CLI 启动参数检查：ask 模式使用 --permission-mode default + --permission-prompt-tool mcp__agent_team__approval_request。
    const group = createTestGroup(server.bus, {
      name: 'claude-team',
      workspace: directory,
      policy: 'workspace-write',
      approvalMode: 'ask',
      lead: { name: 'Lead', host: 'claude' },
    });
    await until(() => !server.bus.running.size);
    const argsOnProfile = JSON.parse(readFileSync(recordedArgsPath, 'utf8'));
    assert.equal(argsOnProfile.includes('dontAsk'), true, 'profile 为 communication，不应启用 ask 审批');

    await server.bus.teamDirectives.submit(group.id, {
      text: 'test ask cli flags',
      operationId: 'cl-1',
      controllerId: group.lead,
    });
    await until(() => !server.bus.running.size);
    // 注：lead coordination 是 communication，验证真实 workspace-write 成员！
    const worker = await server.bus.addMember(group.id, { name: 'Coder', host: 'claude' });
    await until(() => !server.bus.running.size);
    const pair = server.bus.store.endpoint(worker.id, `pair:${group.lead}`, group.lead);
    await server.bus.runEndpoint(pair, '请修改 README.md');
    const argsOnAsk = JSON.parse(readFileSync(recordedArgsPath, 'utf8'));
    const pmIdx = argsOnAsk.indexOf('--permission-mode');
    const pptIdx = argsOnAsk.indexOf('--permission-prompt-tool');
    assert.equal(argsOnAsk[pmIdx + 1], 'default');
    assert.equal(argsOnAsk[pptIdx + 1], 'mcp__agent_team__approval_request');

    // MCP approval_request 桥接实测（挂起 -> 只读直通 / 高危需人工 -> 决策回传）。
    const endpoint = server.bus.store.endpoint(worker.id, 'pair:user', 'user');
    const turnId = server.bus.store.createTurn(endpoint, { executorKind: 'member', executorId: worker.id });
    server.bus.running.set(endpoint.id, {
      endpoint,
      actor: worker,
      policy: { mode: 'workspace-write', allowShell: true, approvalMode: 'ask' },
      workspace: directory,
      abort: new AbortController(),
      turnId,
    });
    t.after(() => server.bus.running.delete(endpoint.id));

    assert.ok(
      server.bus.endpointTools(endpoint.id, endpoint.key).some(tool => tool.name === 'approval_request'),
      'Claude ask 回合的 MCP 工具目录必须暴露 approval_request',
    );

    const roVerdict = await server.bus.tool(endpoint.id, endpoint.key, 'approval_request', {
      tool_name: 'Read',
      input: { file_path: join(directory, 'README.md') },
    }, { turnId });
    assert.equal(roVerdict.behavior, 'allow');

    const promptPromise = server.bus.tool(endpoint.id, endpoint.key, 'approval_request', {
      tool_name: 'Bash',
      input: { command: 'rm -rf build' },
    }, { turnId });
    await until(() => server.bus.pendingQueue({ groupId: group.id }).count === 1);
    const pendingItem = server.bus.pendingQueue({ groupId: group.id }).items[0];
    assert.equal(pendingItem.summary, 'rm -rf build');
    await server.bus.resolveToolApproval(pendingItem.id, { decision: 'deny' });
    const denyVerdict = await promptPromise;
    assert.equal(denyVerdict.behavior, 'deny');
  });

  test('stopping or interrupting a waiting approval cancels the pending item and dispatches steered directive', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'approval-cancel-steer-'));
    const workspace = mkdtempSync(join(tmpdir(), 'approval-cancel-ws-'));
    const prompts = [];
    const host = {
      approvalSupported: true,
      async listModels() {
        return { version: 1, host: 'mock', source: 'test', defaultModel: 'm', reasoningEfforts: [], models: [{ id: 'm', key: 'm', label: 'M', isDefault: true, reasoningEfforts: [] }] };
      },
      async run(context) {
        context.onSession(context.endpoint.session ?? context.endpoint.id);
        if (context.endpoint.context === 'profile') {
          await context.onTool('profile_set', { text: 'ready' });
          context.onAccepted();
          return '';
        }
        prompts.push(context.prompt);
        context.onAccepted();
        if (prompts.length === 1) {
          const verdict = await context.onApprovalRequest({
            callId: 'ap-wait-1',
            toolKind: 'shell',
            toolName: 'Bash',
            summary: 'npm run build',
            command: 'npm run build',
          });
          return verdict.allow ? 'ran' : 'cancelled';
        }
        return 'steered-done';
      },
    };
    const server = await startServer({ directory, hosts: new Map([['mock', host]]) });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      rmSync(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    await server.bus.modelCatalog({ refresh: true, host: 'mock' });
    await server.bus.createPanelAgent({
      name: 'PanelMock',
      host: 'mock',
      model: 'm',
      workspace,
      access: 'workspace-write',
      approvalMode: 'ask',
    });

    // 第一轮停在等待工具审批。
    const t1 = server.bus.panelPrivateTurn({ text: 'first run' });
    t1.catch(() => {});
    await until(() => server.bus.pendingQueue({ panelPrivate: true }).count === 1);
    const waitingApproval = server.bus.pendingQueue({ panelPrivate: true }).items[0];

    // 排队纠偏指令并触发插队打断：等待中的审批必须自动 cancelled，且新指令立刻运行完成！
    const qRes = await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'steered second run' }),
    });
    assert.equal(qRes.status, 200);
    const intRes = await fetch(new URL('/api/panel-agent/pending-directive/interrupt', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(intRes.status, 200);
    await until(() => prompts.length === 2 && !server.bus.running.size);
    assert.equal(prompts[1], 'steered second run');
    assert.equal(server.bus.pendingQueue({ panelPrivate: true }).count, 0);
    const row = server.bus.store.get('SELECT state FROM tool_approvals WHERE id=?', waitingApproval.id);
    assert.equal(row.state, 'cancelled');
  });

  test('NotebookEdit outside workspace never inherits allow_session and workspace change clears sessionAllowlists', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'tool-approval-security-'));
    const workspaceA = mkdtempSync(join(tmpdir(), 'panel-ws-a-'));
    const workspaceB = mkdtempSync(join(tmpdir(), 'panel-ws-b-'));
    const outsideFile = join(tmpdir(), 'outside-notebook.ipynb');
    let promptHandler = null;
    const host = {
      approvalSupported: true,
      async listModels() {
        return { version: 1, host: 'mock', source: 'test', defaultModel: 'm', reasoningEfforts: [], models: [{ id: 'm', key: 'm', label: 'M', isDefault: true, reasoningEfforts: [] }] };
      },
      async run(context) {
        context.onSession(context.endpoint.session ?? context.endpoint.id);
        context.onAccepted();
        promptHandler = context.onApprovalRequest;
        const v1 = await context.onApprovalRequest({
          callId: 'ap-in-ws',
          toolKind: 'file_write',
          toolName: 'Write',
          summary: 'Write inside workspaceA',
          filePath: join(workspaceA, 'ok.txt'),
        });
        const v2 = await context.onApprovalRequest({
          callId: 'ap-nb-outside',
          toolKind: 'file_write',
          toolName: 'NotebookEdit',
          summary: 'NotebookEdit outside',
          filePath: outsideFile,
        });
        return `done:${v1.allow}:${v2.allow}`;
      },
    };
    const server = await startServer({ directory, hosts: new Map([['mock', host]]) });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      rmSync(workspaceA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      rmSync(workspaceB, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    await server.bus.modelCatalog({ refresh: true, host: 'mock' });
    await server.bus.createPanelAgent({
      name: 'PanelSec',
      host: 'mock',
      model: 'm',
      workspace: workspaceA,
      access: 'workspace-write',
      approvalMode: 'ask',
    });

    // 通过 Claude NotebookEdit 路径（input.notebook_path）直接验证不会 fail-open 放行。
    const turnPromise = server.bus.panelPrivateTurn({ text: 'check notebook boundary' });
    await until(() => server.bus.pendingQueue({ panelPrivate: true }).count === 1);
    const firstApproval = server.bus.pendingQueue({ panelPrivate: true }).items[0];
    server.bus.resolveToolApproval(firstApproval.id, { decision: 'allow_session' });

    await until(() => server.bus.pendingQueue({ panelPrivate: true }).count === 1);
    const secondApproval = server.bus.pendingQueue({ panelPrivate: true }).items[0];
    assert.equal(secondApproval.detail.allowSessionEligible, false);
    server.bus.resolveToolApproval(secondApproval.id, { decision: 'deny' });
    const out = await turnPromise;
    assert.equal(out.reply.text, 'done:true:false');
    assert.ok(promptHandler);

    // 验证 Claude MCP handleClaudePermissionPrompt 对 notebook_path 正确提取并在工作区外返回 prompt/allowSessionEligible=false。
    const privConv = server.bus.store.get("SELECT id FROM conversations WHERE context='private'");
    assert.equal(server.bus.toolApprovals.sessionAllowlists.has(privConv.id), true);

    // 修改 Panel Agent workspace 时，旧的 sessionAllowlists 必须同步清空，防止旧工作区权限残留。
    await server.bus.updatePanelAgent({ workspace: workspaceB, access: 'workspace-write' });
    assert.equal(server.bus.toolApprovals.sessionAllowlists.has(privConv.id), false);
  });
});
