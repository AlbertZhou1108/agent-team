import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bus } from '../../bus.mjs';
import { createExternalIdentity, wakeBackoffMs } from '../../control-plane.mjs';
import { CONTROL_CAPABILITIES, CONTROLLER_REQUIRED_CAPABILITIES, assertControlPolicy, assertControlWorkspace, assertControllerCapabilities, normalizeControlCapabilities } from '../../control-capabilities.mjs';
import { fakeHost } from '../support/fixture.mjs';
import { until } from '../support/wait.mjs';
import { deliverExternalWake, externalWakePlan } from '../../external-delivery.mjs';
import { controlHostContext, controlHostSession } from '../../rpc.mjs';
import { fileURLToPath } from 'node:url';

describe('control-plane', () => {
async function untilAsync(fn, message = 'condition timed out', budgetMs = 5000) {
  const end = Date.now() + budgetMs;
  while (!await fn()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function setup(t, { externalWake, capabilities = Object.values(CONTROL_CAPABILITIES), controllerHost = 'codex', controllerSession = 'thread-test' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-team-control-'));
  const wakeCalls = [];
  const host = fakeHost({
    run: async context => {
      context.onAccepted();
      if (context.endpoint.context !== 'profile') {
        if (context.prompt.includes('请发起决策')) {
          await context.onTool('ask', {
            kind: 'input',
            text: '需要用户补充发布说明。',
          });
          return '等待用户决定';
        }
        await context.onTool('send', {
          to: '主 Agent',
          text: '成员已经收到。',
        });
      }
      return 'host final';
    },
  });
  const bus = new Bus({
    directory,
    hosts: new Map([['fake', host]]),
    controlSocketPath: join(directory, 'bus.sock'),
    externalWake: externalWake ?? (async (binding, options) => {
      wakeCalls.push({ binding, options });
      return { supported: true, command: 'codex', args: [] };
    }),
  });
  t.after(async () => {
    if (!bus.closing) await bus.close();
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* 清理失败不影响结论(Windows 句柄/杀软) */ }
  });
  const identity = createExternalIdentity(bus.store, {
    principalName: '测试用户',
    bindingName: '主控会话',
    host: controllerHost,
    session: controllerSession,
    declared: {
      capabilities,
      workspaceRoots: [directory],
      policies: ['communication', 'read-only', 'workspace-write'],
    },
    probed: {
      capabilities,
      workspaceRoots: [directory],
      policies: ['communication', 'read-only', 'workspace-write'],
    },
  });
  const call = async (name, args = {}) => bus.controlTool(identity.binding.id, identity.key, name, args);
  return { bus, directory, identity, call, wakeCalls, host };
}

test('external controller creates and reads a cross-host shaped team without a panel session', async t => {
  const { bus, directory, identity, call, wakeCalls } = setup(t);
  const tools = bus.controlTools(identity.binding.id, identity.key);
  assert.ok(tools.some(tool => tool.name === 'team_create'));
  assert.ok(tools.some(tool => tool.name === 'team_send'));

  const created = await call('team_create', {
    name: '无头团队',
    workspace: directory,
    members: '成员=fake',
    charter: '完成一次端到端协作。',
    policy: 'read-only',
    operationId: 'create-1',
  });
  assert.equal(created.controllerId, identity.principal.id);
  assert.equal(created.replayed, false);
  const replay = await call('team_create', {
    name: '无头团队',
    workspace: directory,
    members: '成员=fake',
    charter: '完成一次端到端协作。',
    policy: 'read-only',
    operationId: 'create-1',
  });
  assert.equal(replay.team.id, created.team.id);
  assert.equal(replay.replayed, true);
  await assert.rejects(
    () => call('team_create', {
      name: '无头团队',
      workspace: directory,
      members: '成员=fake',
      charter: '完成一次端到端协作。',
      policy: 'read-only',
      allowShell: true,
      operationId: 'create-1',
    }),
    /不同建群内容/,
  );

  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  const snapshot = await call('team_snapshot', { teamId: created.team.id });
  assert.equal(snapshot.controller.kind, 'external_agent');
  assert.equal(snapshot.controller.id, identity.principal.id);
  assert.equal(snapshot.members.length, 1);
  const projected = bus.overview().panelTeams.find(team => team.id === created.team.id);
  assert.equal(projected.relation, null);
  assert.equal(projected.controller.kind, 'external_agent');
  assert.equal(projected.controller.name, identity.principal.name);

  await call('control_wake_test');
  const sent = await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '请确认收到。',
  });
  assert.ok(sent.messageId);
  await untilAsync(
    async () => (await call('control_status')).delivery.pending === 1,
    'member reply was not queued for the external controller',
  );
  await until(() => wakeCalls.length === 2, 'external wake was not attempted');
  assert.equal((await call('control_status')).delivery.wake.sent, 1);
  assert.equal((await call('control_status')).delivery.wake.started, 1);
  bus.pump();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakeCalls.length, 2, 'the same pending delivery must not wake twice');
  const inbox = await call('control_inbox', { limit: 20 });
  assert.equal(inbox.deliveries.length, 1);
  assert.equal(inbox.deliveries[0].payload.teamId, created.team.id);
  assert.equal(inbox.deliveries[0].payload.message.text, '成员已经收到。');
  assert.equal(inbox.deliveries[0].payload.message.awaiting, 0);
  assert.deepEqual(await call('control_inbox', { limit: 20 }).then(value => value.deliveries), []);
  assert.equal((await call('control_status')).delivery.pending, 0);
  assert.equal(wakeCalls.length, 2);
  assert.equal(wakeCalls[1].binding.host, 'codex');
  assert.equal(wakeCalls[1].options.count, 1);
  assert.deepEqual((await call('control_status')).wake, {
    state: 'ready',
    mode: 'codex',
    reason: null,
  });
  assert.equal((await call('team_archive', { teamId: created.team.id })).team.state, 'archived');
});

test('active wake is advertised but remains unverified before a real wake starts', async t => {
  const { identity, call } = setup(t);
  const protocol = await call('control_protocol');
  assert.ok(protocol.capabilities.capabilities.includes(CONTROL_CAPABILITIES.sessionWake));
  const status = await call('control_status');
  assert.deepEqual(status.wake, {
    state: 'unverified',
    mode: 'codex',
    reason: '尚未通过真实主动唤醒验证',
  });
  assert.equal(status.binding.host, 'codex');
  assert.equal(status.binding.id, identity.binding.id);
});

test('headless work is gated until wake verification or binding pull-only acceptance', async t => {
  const { bus, directory, call, identity } = setup(t, {
    externalWake: async () => ({ supported: true, state: 'started', mode: 'codex' }),
  });
  const created = await call('team_create', {
    name: '门禁团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  assert.equal(created.headless.state, 'provisioning');
  assert.equal((await call('team_snapshot', { teamId: created.team.id })).headless.state, 'provisioning');
  let blocked;
  await assert.rejects(
    async () => {
      try {
        await call('team_send', {
          teamId: created.team.id,
          to: '成员',
          text: '现在开始工作。',
        });
      } catch (error) {
        blocked = error;
        throw error;
      }
    },
    /headless_not_ready/,
  );
  assert.equal(blocked.code, 'headless_not_ready');
  assert.equal(blocked.details.wake.state, 'provisioning');
  const verified = await call('control_wake_test');
  assert.deepEqual(verified.wake, { state: 'ready', mode: 'codex', reason: null });
  const sent = await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '验证后开始工作。',
  });
  assert.ok(sent.messageId);

  const fallbackIdentity = createExternalIdentity(bus.store, {
    principalName: '仅拉取用户',
    bindingName: '仅拉取会话',
    host: 'codex',
    session: 'thread-fallback',
    declared: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
    probed: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
  });
  const fallbackCall = (name, args = {}) =>
    bus.controlTool(fallbackIdentity.binding.id, fallbackIdentity.key, name, args);
  const fallbackTeam = await fallbackCall('team_create', {
    name: '拉取团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  const accepted = await fallbackCall('control_accept_pull_only');
  assert.equal(accepted.wake.state, 'degraded');
  const fallbackSent = await fallbackCall('team_send', {
    teamId: fallbackTeam.team.id,
    to: '成员',
    text: '仅拉取路径。',
  });
  assert.ok(fallbackSent.messageId);
  assert.notEqual(identity.binding.id, fallbackIdentity.binding.id);
});

test('headless controller configures member models through the live catalog', async t => {
  const { host, call, directory } = setup(t, {
    externalWake: async () => ({ supported: true, state: 'started', mode: 'codex' }),
  });
  host.listModels = async () => ({
    version: 1,
    host: 'fake',
    source: 'test',
    defaultModel: 'fast',
    reasoningEfforts: [],
    models: [
      {
        key: 'fast',
        id: 'fast',
        label: 'Fast',
        reasoningEfforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        defaultReasoningEffort: 'high',
        isDefault: true,
      },
      {
        key: 'deep',
        id: 'deep',
        label: 'Deep',
        reasoningEfforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        defaultReasoningEffort: 'high',
        isDefault: false,
      },
    ],
  });
  const created = await call('team_create', {
    name: '模型配置团队',
    workspace: directory,
    members: [{
      name: '成员',
      host: 'fake',
      model: 'deep',
      reasoningEffort: 'low',
    }],
    policy: 'read-only',
  });
  let snapshot = await call('team_snapshot', { teamId: created.team.id });
  assert.equal(snapshot.members[0].model, 'deep');
  assert.equal(snapshot.members[0].reasoning_effort, 'low');
  await call('team_member_model', {
    teamId: created.team.id,
    member: '成员',
    model: 'fast',
    reasoningEffort: 'high',
  });
  snapshot = await call('team_snapshot', { teamId: created.team.id });
  assert.equal(snapshot.members[0].model, 'fast');
  assert.equal(snapshot.members[0].reasoning_effort, 'high');
  await assert.rejects(
    () => call('team_member_model', {
      teamId: created.team.id,
      member: '成员',
      model: 'missing',
      reasoningEffort: 'low',
    }),
    /不在该成员宿主目录/,
  );
});

test('team creation retries a transient live model catalog failure', async t => {
  const { host, call, directory } = setup(t, {
    externalWake: async () => ({ supported: true, state: 'started', mode: 'codex' }),
  });
  const catalog = {
    version: 1,
    host: 'fake',
    source: 'test',
    defaultModel: 'fast',
    reasoningEfforts: [],
    models: [{
      key: 'fast',
      id: 'fast',
      label: 'Fast',
      reasoningEfforts: [{ id: 'low', label: 'Low' }],
      defaultReasoningEffort: 'low',
      isDefault: true,
    }],
  };
  let attempts = 0;
  host.listModels = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('无法确认检测进程已停止');
    return catalog;
  };
  const created = await call('team_create', {
    name: '目录重试团队',
    workspace: directory,
    members: [{ name: '成员', host: 'fake', model: 'fast', reasoningEffort: 'low' }],
    policy: 'read-only',
  });
  assert.equal(attempts, 2);
  const snapshot = await call('team_snapshot', { teamId: created.team.id });
  assert.equal(snapshot.members[0].model, 'fast');
});

test('workspace-write is a ceiling and dispatch rejects missing member capabilities', async t => {
  const { host, call, directory } = setup(t, {
    externalWake: async () => ({ supported: true, state: 'started', mode: 'codex' }),
  });
  host.executionCapabilities = async ({ mode }) => mode !== 'communication'
    ? {
        effectivePolicy: 'read-only',
        capabilities: ['exec.read'],
        reason: '宿主无法保证工作区写边界',
      }
    : { effectivePolicy: 'communication', capabilities: [], reason: '仅通信' };
  const created = await call('team_create', {
    name: '有效策略团队',
    workspace: directory,
    members: [{ name: '成员', host: 'fake' }],
    policy: 'workspace-write',
  });
  await call('control_wake_test');
  const snapshot = await call('team_snapshot', { teamId: created.team.id });
  assert.deepEqual(snapshot.members[0].executionPolicy, {
    requested: 'workspace-write',
    effective: 'read-only',
    capabilities: ['exec.read'],
    reason: '宿主无法保证工作区写边界',
  });
  let capabilityError;
  await assert.rejects(
    async () => {
      try {
        await call('team_send', {
          teamId: created.team.id,
          to: '成员',
          text: '请修改文件。',
          requiredCapabilities: ['file.write', 'filesystem.boundary'],
        });
      } catch (error) {
        capabilityError = error;
        throw error;
      }
    },
    /capability_required/,
  );
  assert.equal(capabilityError.code, 'capability_required');
  // 调用方仍可传旧词：file.write 与 filesystem.boundary 都归一化为 exec.write，去重后只报一项。
  assert.deepEqual(capabilityError.details.missingCapabilities, ['exec.write']);
  const sent = await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '请阅读文件。',
    requiredCapabilities: ['file.read'],
  });
  assert.ok(sent.messageId);
});

test('headless snapshots expose capability cards and enforce the context window requirement', async t => {
  const { host, call, directory } = setup(t, {
    externalWake: async () => ({ supported: true, state: 'started', mode: 'codex' }),
  });
  host.executionCapabilities = async ({ mode }) => mode === 'communication'
    ? { effectivePolicy: 'communication', capabilities: [], reason: '仅通信' }
    : { effectivePolicy: 'read-only', capabilities: ['exec.read'], reason: '宿主无法保证工作区写边界' };
  host.listModels = async () => ({
    version: 1,
    host: 'fake',
    source: 'test',
    defaultModel: 'vision',
    reasoningEfforts: [],
    models: [{
      key: 'vision',
      id: 'vision',
      label: 'Vision',
      provider: 'fake-provider',
      inputModalities: ['text', 'image'],
      contextWindow: 64000,
      reasoningEfforts: [{ id: 'low', label: 'Low' }],
      defaultReasoningEffort: 'low',
      isDefault: true,
    }],
  });
  const created = await call('team_create', {
    name: '名片团队',
    workspace: directory,
    members: [{ name: '成员', host: 'fake', model: 'vision', reasoningEffort: 'low' }],
    policy: 'workspace-write',
  });
  await call('control_wake_test');
  const snapshot = await call('team_snapshot', { teamId: created.team.id });
  const member = snapshot.members[0];
  assert.equal(member.capabilityCard.model.knownInCatalog, true);
  assert.equal(member.capabilityCard.model.id, 'vision');
  assert.equal(member.capabilityCard.model.provider, 'fake-provider');
  assert.equal(member.capabilityCard.model.contextWindow, 64000);
  assert.deepEqual(member.capabilityCard.model.inputModalities, ['text', 'image']);
  assert.equal(member.capabilityCard.model.reasoningEffort, 'low');
  assert.deepEqual(member.capabilityCard.effectiveCapabilities, {
    'exec.read': true,
    'exec.write': false,
    'exec.shell': false,
    'modal.image': true,
    'tool.browser': false,
  });
  assert.equal(member.capabilityCard.effectivePolicy.ceiling, 'workspace-write');
  assert.equal(member.capabilityCard.effectivePolicy.mode, 'read-only');
  assert.equal(member.capabilityCard.modelSummary.host, 'fake');
  assert.equal(member.capabilityCard.modelSummary.model, 'vision');
  // 外部桌面主控按绑定声明投影：没有 exec/modal 声明就如实标 false/'unknown'。
  assert.equal(snapshot.controller.kind, 'external_agent');
  assert.equal(snapshot.controller.capabilityCard.model.knownInCatalog, false);
  assert.equal(snapshot.controller.capabilityCard.effectiveCapabilities['exec.read'], false);
  assert.equal(snapshot.controller.capabilityCard.effectiveCapabilities['modal.image'], 'unknown');
  const members = await call('team_members', { teamId: created.team.id });
  assert.deepEqual(members.members[0].capabilityCard, member.capabilityCard);

  let windowError;
  await assert.rejects(
    async () => {
      try {
        await call('team_send', {
          teamId: created.team.id,
          to: '成员',
          text: '请阅读长文档。',
          minContextWindow: 128000,
        });
      } catch (error) {
        windowError = error;
        throw error;
      }
    },
    /capability_required/,
  );
  assert.equal(windowError.code, 'capability_required');
  assert.deepEqual(windowError.details.missingCapabilities, ['minContextWindow']);
  assert.ok(windowError.details.reasons.some(reason => /上下文窗口/.test(reason)));

  const sent = await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '请阅读短文档。',
    minContextWindow: 32000,
  });
  assert.ok(sent.messageId);
});

test('external binding rejects bad keys, foreign teams and workspaces outside its roots', async t => {
  const { bus, directory, identity, call } = setup(t);
  assert.throws(
    () => bus.controlTools(identity.binding.id, 'wrong-key'),
    /连接凭据无效/,
  );

  const created = await call('team_create', {
    name: '受控团队',
    workspace: directory,
    members: '',
    policy: 'read-only',
  });
  const another = createExternalIdentity(bus.store, {
    principalName: '另一个用户',
    bindingName: '另一个会话',
    host: 'claude',
    declared: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
    probed: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
  });
  await assert.rejects(
    () => Promise.resolve(bus.controlTool(another.binding.id, another.key, 'team_snapshot', { teamId: created.team.id })),
    /无权访问/,
  );
  await assert.rejects(
    () => Promise.resolve(call('team_create', {
      name: '越界团队',
      workspace: join(directory, '..'),
      members: '',
    })),
    /workspace roots/,
  );
});

test('workspace roots reject symlinks that resolve outside the registered boundary', async t => {
  const { directory, call } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'agent-team-outside-'));
  t.after(() => { try { rmSync(outside, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* 清理失败不影响结论(Windows 句柄/杀软) */ } });
  const link = join(directory, 'outside-link');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
      t.skip(`当前平台不能创建目录链接: ${error.code}`);
      return;
    }
    throw error;
  }
  await assert.rejects(
    () => call('team_create', {
      name: '链接越界团队',
      workspace: link,
      members: '',
    }),
    /workspace roots/,
  );
  assert.deepEqual((await call('control_teams')).teams, []);
});

test('credential rotation clears the previous binding wake configuration', async t => {
  const { bus, identity } = setup(t);
  bus.controlTools(identity.binding.id, identity.key);
  const rotated = createExternalIdentity(bus.store, {
    principalName: identity.principal.name,
    bindingName: identity.binding.name,
    host: 'codex',
    session: 'rotated-thread',
    declared: identity.capabilities,
    probed: identity.capabilities,
  });
  assert.equal(rotated.binding.wake_config, null);
  assert.equal(rotated.binding.session, 'rotated-thread');
  assert.throws(() => bus.controlTools(identity.binding.id, identity.key), /连接凭据无效/);
});

test('one principal can connect twice but only the active binding can write a team', async t => {
  const { bus, directory, identity, call } = setup(t);
  const created = await call('team_create', {
    name: '绑定席位团队',
    workspace: directory,
    members: '',
    policy: 'read-only',
  });
  const second = createExternalIdentity(bus.store, {
    principalName: identity.principal.name,
    bindingName: '第二个会话',
    host: 'claude',
    declared: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
    probed: {
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: [directory],
      policies: ['read-only'],
    },
  });
  const secondCall = (name, args = {}) => bus.controlTool(second.binding.id, second.key, name, args);
  assert.equal((await secondCall('team_snapshot', { teamId: created.team.id })).team.id, created.team.id);
  // 同一 principal 的两个会话互相独立:列表只给建立过关系的会话;接管前不出现。
  assert.deepEqual((await secondCall('control_teams')).teams, []);
  await assert.rejects(
    () => secondCall('team_tasks_set', { teamId: created.team.id, tasks: [] }),
    /team_activate/,
  );
  assert.equal((await secondCall('team_activate', { teamId: created.team.id })).activeBindingId, second.binding.id);
  assert.equal((await secondCall('control_teams')).teams[0].active, true);
  // 原席位会话保留关系,列表可见但不再是活跃席位,写被拒绝。
  const originalListed = await call('control_teams');
  assert.equal(originalListed.teams.length, 1);
  assert.equal(originalListed.teams[0].active, false);
  await assert.rejects(
    () => call('team_tasks_set', { teamId: created.team.id, tasks: [] }),
    /team_activate/,
  );
});

test('member decision requests reach the controller and structured answers wake the requester', async t => {
  const { bus, directory, call } = setup(t);
  const created = await call('team_create', {
    name: '决策团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  const member = bus.members(created.team.id)[0];
  const decision = bus.controlPlane.requestDecision({
    groupId: created.team.id,
    memberId: member.id,
    payload: {
      kind: 'choice',
      text: '选择发布窗口',
      options: ['今天', '明天'],
      cardOnly: true,
    },
  });
  await untilAsync(
    async () => (await call('control_status')).delivery.pending === 1,
    'decision request was not queued',
  );
  const inbox = await call('control_inbox');
  assert.equal(inbox.deliveries[0].payload.message.text, '选择发布窗口');
  const pending = await call('control_decisions', { teamId: created.team.id });
  assert.equal(pending.decisions[0].id, decision.decisionId);
  assert.deepEqual(pending.decisions[0].payload.options, ['今天', '明天']);

  const answered = await call('team_decision_answer', {
    teamId: created.team.id,
    requestId: decision.decisionId,
    answer: '明天',
  });
  assert.equal(answered.state, 'answered');
  assert.equal(answered.requesterMemberId, member.id);
  assert.deepEqual((await call('control_decisions', { teamId: created.team.id })).decisions, []);
  const shared = await call('team_read', { teamId: created.team.id, limit: 50 });
  assert.ok(
    shared.messages.some(message => message.id === answered.messageId),
    JSON.stringify(shared),
  );
  const answer = shared.messages.find(message => message.id === answered.messageId);
  assert.equal(answer.replyTo, pending.decisions[0].request_message_id);
  const userMessages = await call('team_read', {
    teamId: created.team.id,
    sender: 'user',
    limit: 50,
  });
  assert.ok(userMessages.messages.some(message => message.id === answered.messageId));
});

test('member ask tool routes through the external controller without a panel card', async t => {
  const { bus, directory, call } = setup(t);
  const created = await call('team_create', {
    name: '无头提问团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  await call('control_wake_test');
  await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '请发起决策并等待用户。',
  });
  await untilAsync(
    async () => (await call('control_status')).decisions === 1,
    'member ask did not create an external decision request',
  );
  const decisions = await call('control_decisions', { teamId: created.team.id });
  assert.equal(decisions.decisions.length, 1);
  assert.equal(decisions.decisions[0].payload.kind, 'input');
  assert.equal(decisions.decisions[0].payload.text, '需要用户补充发布说明。');
  assert.equal((await call('control_inbox')).deliveries[0].payload.kind, 'send');
});

test('pending external controller deliveries and bindings survive a service restart', async t => {
  const { bus, directory, identity, call } = setup(t);
  const created = await call('team_create', {
    name: '重启团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  const member = bus.members(created.team.id)[0];
  bus.store.append(created.team.id, member.id, identity.principal.id, 'send', '服务重启前的回复', null, false);
  bus.pump();
  await untilAsync(
    async () => (await call('control_status')).delivery.pending === 1,
    'pending external delivery was not persisted',
  );
  await bus.close();

  const reopened = new Bus({ directory, hosts: new Map([['fake', fakeHost({ profileText: null })]]) });
  try {
    const inbox = await reopened.controlTool(identity.binding.id, identity.key, 'control_inbox', { limit: 10 });
    assert.equal(inbox.deliveries.length, 1);
    assert.equal(inbox.deliveries[0].payload.message.text, '服务重启前的回复');
    assert.equal(inbox.deliveries[0].state, 'delivered');
    assert.equal((await reopened.controlTool(identity.binding.id, identity.key, 'control_status', {})).delivery.pending, 0);
  } finally {
    await reopened.close();
  }
});

test('protocol mismatch degrades to read-only tools and blocks control writes', async t => {
  const { bus, directory, identity, call } = setup(t);
  const created = await call('team_create', {
    name: '版本团队',
    workspace: directory,
    members: '',
    policy: 'read-only',
  });
  const tools = bus.controlTools(identity.binding.id, identity.key, 999);
  assert.ok(tools.some(tool => tool.name === 'control_protocol'));
  assert.ok(tools.some(tool => tool.name === 'team_snapshot'));
  assert.ok(!tools.some(tool => tool.name === 'team_create'));
  assert.ok(!tools.some(tool => tool.name === 'team_send'));
  const protocol = await bus.controlTool(identity.binding.id, identity.key, 'control_protocol', {}, 999);
  assert.equal(protocol.protocol.compatible, false);
  assert.equal(protocol.protocol.readOnly, true);
  await assert.rejects(
    () => bus.controlTool(identity.binding.id, identity.key, 'team_archive', { teamId: created.team.id }, 999),
    /MCP 协议不兼容/,
  );
});

test('decision tools require an explicit user elicitation capability', async t => {
  const { bus, directory, identity, call } = setup(t, { capabilities: [...CONTROLLER_REQUIRED_CAPABILITIES] });
  const created = await call('team_create', {
    name: '无提问能力团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  const tools = bus.controlTools(identity.binding.id, identity.key);
  assert.ok(!tools.some(tool => tool.name === 'control_decisions'));
  assert.ok(!tools.some(tool => tool.name === 'team_decision_answer'));
  await assert.rejects(
    () => call('control_decisions', { teamId: created.team.id }),
    /user\.elicit/,
  );
  const member = bus.members(created.team.id)[0];
  assert.throws(
    () => bus.controlPlane.requestDecision({
      groupId: created.team.id,
      memberId: member.id,
      payload: { kind: 'input', text: '需要用户输入' },
    }),
    /user\.elicit/,
  );
});

test('unsupported active wake stays pending and is visible in control status', async t => {
  let wakeAttempts = 0;
  const { bus, directory, identity, call } = setup(t, {
    externalWake: async (_binding, _options) => {
      wakeAttempts += 1;
      return wakeAttempts === 1
        ? { supported: false, reason: '宿主未提供会话注入 API' }
        : { supported: true };
    },
  });
  const created = await call('team_create', {
    name: '仅拉取团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await until(() => bus.running.size === 0, 'member profile turns did not settle');
  const failed = await call('control_wake_test');
  assert.equal(failed.wake.state, 'unsupported');
  await call('control_accept_pull_only');
  await call('team_send', {
    teamId: created.team.id,
    to: '成员',
    text: '请回复。',
  });
  await untilAsync(
    async () => (await call('control_status')).delivery.pending === 1,
    'pull-only delivery was not retained',
  );
  const status = await call('control_status');
  assert.equal(status.delivery.pending, 1);
  assert.equal(status.wake.state, 'degraded');
  assert.equal(status.delivery.wake.pending, 1);
  await bus.controlTool(identity.binding.id, identity.key, 'control_protocol', {}, 1, 'new-thread');
  const recovered = await call('control_wake_test');
  assert.equal(recovered.wake.state, 'ready');
  await untilAsync(
    async () => (await call('control_status')).delivery.wake.sent === 1,
    'wake recovery did not retry the unsupported delivery',
  );
  assert.equal((await call('control_inbox')).deliveries.length, 1);
});

test('a wake that returns failed is recorded as degraded with the host reason', async t => {
  const { bus, directory, call } = setup(t, {
    externalWake: async (_binding, options) => {
      if (options.verification) return { supported: true, state: 'started' };
      return {
        supported: true,
        state: 'failed',
        reason: 'session "thread-test" is already owned by an active write handle',
      };
    },
  });
  const created = await call('team_create', {
    name: '锁冲突团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await untilAsync(async () => bus.running.size === 0, 'member profile turns did not settle');
  await call('control_wake_test');
  await call('team_send', { teamId: created.team.id, to: '成员', text: '请处理。' });
  await untilAsync(async () => {
    const status = await call('control_status');
    return status.wake.state === 'degraded';
  }, 'a failed wake was not recorded as degraded');
  const status = await call('control_status');
  assert.match(status.wake.reason, /already owned by an active write handle/);
});

test('active wake is serialized for one controller session', async t => {
  let active = 0;
  let maximum = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const { call, directory } = setup(t, {
    externalWake: async (_binding, options) => {
      if (options.verification) return { supported: true, state: 'started' };
      active += 1;
      maximum = Math.max(maximum, active);
      await blocked;
      active -= 1;
      return { supported: true, state: 'started' };
    },
  });
  const created = await call('team_create', {
    name: '串行唤醒团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  await call('control_wake_test');
  maximum = 0;
  await call('team_send', { teamId: created.team.id, to: '成员', text: '第一项' });
  await untilAsync(() => active === 1, 'first wake did not start');
  await call('team_send', { teamId: created.team.id, to: '成员', text: '第二项' });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(maximum, 1);
  release();
  let claimed = 0;
  await untilAsync(async () => {
    claimed += (await call('control_inbox', { limit: 100 })).deliveries.length;
    return claimed === 2;
  }, 'serialized wakes did not settle');
});

test('zcode controller reaches wake ready and receives the member reply', async t => {
  const { call, wakeCalls, directory } = setup(t, { controllerHost: 'zcode', controllerSession: 'sess-zcode-1' });
  const tools = await call('control_protocol');
  assert.ok(tools.capabilities.capabilities.includes(CONTROL_CAPABILITIES.sessionWake));
  const verified = await call('control_wake_test');
  assert.equal(verified.wake.state, 'ready');
  assert.equal(verified.wake.mode, 'zcode');
  const created = await call('team_create', {
    name: 'ZCode 无头团队',
    workspace: directory,
    members: '成员=fake',
    policy: 'read-only',
  });
  assert.equal(created.headless.state, 'ready');
  await call('team_send', { teamId: created.team.id, to: '成员', text: '请确认收到。' });
  await untilAsync(
    async () => (await call('control_status')).delivery.pending === 1,
    'member reply was not queued for the zcode controller',
  );
  await until(() => wakeCalls.length === 2, 'external wake was not attempted for zcode');
  assert.equal(wakeCalls[1].binding.host, 'zcode');
  const inbox = await call('control_inbox', { limit: 20 });
  assert.equal(inbox.deliveries.length, 1);
  assert.equal(inbox.deliveries[0].payload.message.text, '成员已经收到。');
});
});

describe('external-delivery', () => {
const binding = {
  status: 'active',
  host: 'codex',
  command: '/custom/codex',
  session: 'thread-1',
  wake_config: JSON.stringify({
    command: '/node',
    args: ['/cli.mjs', 'mcp', '--socket', '/tmp/bus.sock', '--client', 'binding-1'],
    env: { AGENT_TEAM_CLIENT_KEY: 'secret' },
  }),
};

test('Codex wake plan uses app-server queue with the MCP server reattached', () => {
  const plan = externalWakePlan(binding, { teamName: '团队', count: 2, workspace: '/workspace' });
  assert.equal(plan.supported, true);
  assert.equal(plan.command, '/custom/codex');
  assert.equal(plan.driver, 'codex-app-server');
  assert.equal(plan.threadId, 'thread-1');
  assert.equal(plan.cwd, '/workspace');
  assert.match(plan.text, /control_inbox/);
  assert.match(plan.text, /2 条待处理/);
  assert.deepEqual(plan.mcpConfig, {
    command: '/node',
    args: ['/cli.mjs', 'mcp', '--socket', '/tmp/bus.sock', '--client', 'binding-1'],
    env: { AGENT_TEAM_CLIENT_KEY: 'secret' },
  });
});

test('Claude Code wake plan uses CLI resume with the MCP server config file', () => {
  const plan = externalWakePlan({ ...binding, host: 'claude', command: '/custom/claude' }, { teamName: '团队', count: 2, workspace: '/workspace' });
  assert.equal(plan.supported, true);
  assert.equal(plan.command, '/custom/claude');
  assert.equal(plan.driver, 'claude-cli-resume');
  assert.equal(plan.threadId, 'thread-1');
  assert.equal(plan.cwd, '/workspace');
  assert.deepEqual(plan.mcpConfig, binding.wake_config ? JSON.parse(binding.wake_config) : null);
});

test('missing session or unsupported host stays pull-only', () => {
  assert.equal(externalWakePlan({ ...binding, session: null }, { teamName: 't', count: 1 }).supported, false);
  assert.equal(externalWakePlan({ ...binding, host: 'workbuddy' }, { teamName: 't', count: 1 }).supported, false);
  assert.equal(externalWakePlan({ ...binding, wake_config: null }, { teamName: 't', count: 1 }).supported, false);
});

test('wake verification uses a non-business prompt and does not claim the inbox', () => {
  const plan = externalWakePlan(binding, {
    teamName: '团队',
    count: 0,
    verification: true,
  });
  assert.match(plan.text, /control_protocol/);
  assert.doesNotMatch(plan.text, /请调用 control_inbox/);
  assert.match(plan.text, /不是业务消息/);
});

test('delivery delegates the structured wake plan to the host driver', async () => {
  const calls = [];
  const result = await deliverExternalWake(binding, { teamName: '团队', count: 1 }, {
    wake: async plan => {
      calls.push(plan);
      return { supported: true, state: 'started', mode: 'codex' };
    },
  });
  assert.equal(result.supported, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].driver, 'codex-app-server');
  assert.equal(calls[0].command, '/custom/codex');
});

test('a changed wake fingerprint blocks automatic wake until explicit retest', async () => {
  let called = 0;
  const result = await deliverExternalWake({
    ...binding,
    wake_fingerprint: 'old-fingerprint',
  }, { teamName: '团队', count: 1 }, {
    wake: async () => {
      called += 1;
      return { supported: true, state: 'started' };
    },
  });
  assert.equal(called, 0);
  assert.equal(result.supported, true);
  assert.equal(result.state, 'failed');
  assert.match(result.reason, /重新执行验证/);
});

test('wake backoff grows then stops', () => {
  assert.equal(wakeBackoffMs(1), 60_000);
  assert.equal(wakeBackoffMs(2), 5 * 60_000);
  assert.equal(wakeBackoffMs(3), 15 * 60_000);
  assert.equal(wakeBackoffMs(4), null);
  assert.equal(wakeBackoffMs(0), null);
});
});

describe('control-capabilities', () => {
test('controller capabilities require delivery and observation', () => {
  assert.throws(
    () => assertControllerCapabilities({
      capabilities: [CONTROL_CAPABILITIES.messageDelivery],
    }),
    /turn\.observe/,
  );
  assert.deepEqual(
    assertControllerCapabilities({
      capabilities: Object.values(CONTROL_CAPABILITIES),
      workspaceRoots: ['/workspace'],
      policies: ['read-only'],
    }).workspaceRoots,
    ['/workspace'],
  );
});

test('legacy capability ids normalize to the unified vocabulary', () => {
  const legacy = normalizeControlCapabilities({
    capabilities: ['session.identity', 'session.status', 'notification.native'],
  });
  assert.deepEqual(legacy.capabilities, ['session.deliver', 'turn.observe', 'user.notify']);
});

test('workspace roots use path boundaries rather than string prefixes', () => {
  const capabilities = normalizeControlCapabilities({ workspaceRoots: ['/work/team'] });
  assert.equal(assertControlWorkspace(capabilities, '/work/team/project'), '/work/team/project');
  assert.throws(() => assertControlWorkspace(capabilities, '/work/team-other'), /workspace roots/);
});

test('policy and capability inputs reject unknown or malformed values', () => {
  assert.throws(() => normalizeControlCapabilities({ capabilities: ['made-up'] }), /未知宿主能力/);
  assert.throws(() => normalizeControlCapabilities({ policies: ['full-access'] }), /未知策略/);
  const capabilities = normalizeControlCapabilities({ policies: ['read-only'] });
  assert.throws(() => assertControlPolicy(capabilities, 'workspace-write'), /不允许策略/);
});
});

describe('control-host-session', () => {
test('control host session distinguishes top-level Codex from nested subagent threads', () => {
  assert.equal(controlHostSession({
    CODEX_THREAD_ID: 'thread-root',
    CODEX_SESSION_ID: 'thread-root',
  }), 'thread-root');
  assert.equal(controlHostSession({
    CODEX_THREAD_ID: 'thread-child',
    CODEX_SESSION_ID: 'thread-root',
  }), null);
  assert.equal(controlHostContext({
    CODEX_THREAD_ID: 'thread-child',
    CODEX_SESSION_ID: 'thread-root',
  }).clearExistingSession, true);
});

test('control host session supports explicit wakeable sessions and a wake disable switch', () => {
  assert.equal(controlHostSession({
    AGENT_TEAM_HOST_SESSION: 'explicit-thread',
    CODEX_THREAD_ID: 'thread-child',
    CODEX_SESSION_ID: 'thread-root',
  }), 'explicit-thread');
  assert.equal(controlHostSession({
    AGENT_TEAM_DISABLE_ACTIVE_WAKE: '1',
    AGENT_TEAM_HOST_SESSION: 'explicit-thread',
    CODEX_THREAD_ID: 'thread-root',
    CODEX_SESSION_ID: 'thread-root',
  }), null);
  assert.equal(controlHostContext({ AGENT_TEAM_DISABLE_ACTIVE_WAKE: '1' }).clearExistingSession, true);
  assert.equal(controlHostSession({ CLAUDE_SESSION_ID: 'claude-thread' }), 'claude-thread');
  assert.equal(controlHostSession({ ZCODE_SESSION_ID: 'sess-zcode' }), 'sess-zcode');
  assert.equal(controlHostSession({ DSH_SESSION_ID: 'session-dsh' }), 'session-dsh');
  assert.equal(controlHostSession({ ZCODE_SESSION_ID: 'sess-zcode', DSH_SESSION_ID: 'session-dsh' }), 'sess-zcode');
  assert.equal(controlHostSession({ CODEX_SESSION_ID: 'codex-first', ZCODE_SESSION_ID: 'sess-zcode' }), 'codex-first');
  assert.equal(controlHostSession({}), null);
});
});

describe('control-tools-no-delete', () => {
const source = readFileSync(fileURLToPath(new URL('../../control/tools.mjs', import.meta.url)), 'utf8');
const names = [...source.matchAll(/\['((?:control|team)_[a-z_]+)'/g)].map(match => match[1]);

test('外部主控工具面不提供永久删除', () => {
  assert.ok(names.length > 0, '应能解析出控制面工具名');
  assert.deepEqual(
    names.filter(name => /delete|remove|purge|destroy/i.test(name)),
    [],
    '外部主控不得拥有删除类工具',
  );
});

test('归档是唯一的下线动作,且明确不能永久删除', () => {
  assert.ok(names.includes('team_archive'), '归档工具必须存在');
  assert.match(source, /team_archive', '归档受控团队；外部主控不能永久删除团队/);
});
});
