import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEND_MODE,
  EDIT_HOLD_TTL_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
  normalizeSendMode,
  isEditHoldActive,
  computeEditHoldUntil,
  decideSendAction,
  decideOutboxConsumption,
  decidePendingMutation,
  decideStopEscalation,
} from '../../core/dispatch-decisions.mjs';
import {
  DEFAULT_APPROVAL_MODE,
  normalizeApprovalMode,
  effectiveApprovalMode,
  classifyToolAction,
  extractSafeShellPrefix,
  isPathInsideWorkspace,
  decideToolApproval,
  applyApprovalDecision,
  cancelPendingApprovalsForTurn,
} from '../../core/approval-decisions.mjs';
import { EventSink } from '../../events/sink.mjs';

test('dispatch-decisions: send mode normalization and send routing', () => {
  assert.equal(normalizeSendMode(undefined), DEFAULT_SEND_MODE);
  assert.equal(normalizeSendMode(null), 'queue');
  assert.equal(normalizeSendMode('queue'), 'queue');
  assert.equal(normalizeSendMode('interrupt'), 'interrupt');
  assert.throws(() => normalizeSendMode('burst'), /无效的默认发送行为/);

  // 已有 1 条待投递指令时，严格拦截第二条，无论当前是否运行。
  const blocked = decideSendAction({ isRunning: true, hasPendingDirective: true, defaultSendMode: 'queue' });
  assert.equal(blocked.action, 'reject');
  assert.equal(blocked.status, 409);
  assert.equal(blocked.code, 'PENDING_DIRECTIVE_EXISTS');

  // 空闲直接派发；运行中默认排队；配置 interrupt 或单次覆写则打断并派发。
  assert.deepEqual(
    decideSendAction({ isRunning: false, hasPendingDirective: false, defaultSendMode: 'queue' }),
    { action: 'dispatch_now' },
  );
  assert.deepEqual(
    decideSendAction({ isRunning: true, hasPendingDirective: false, defaultSendMode: 'queue' }),
    { action: 'enqueue' },
  );
  assert.deepEqual(
    decideSendAction({ isRunning: true, hasPendingDirective: false, defaultSendMode: 'interrupt' }),
    { action: 'interrupt_and_dispatch' },
  );
  assert.deepEqual(
    decideSendAction({ isRunning: true, hasPendingDirective: false, defaultSendMode: 'queue', overrideMode: 'interrupt' }),
    { action: 'interrupt_and_dispatch' },
  );
});

test('dispatch-decisions: Edit Hold lock, TTL expiry, outbox consumption and mutation guards', () => {
  const now = 1_700_000_000_000;
  const futureIso = computeEditHoldUntil(now);
  assert.equal(Date.parse(futureIso), now + EDIT_HOLD_TTL_MS);
  assert.equal(isEditHoldActive(futureIso, now + 10_000), true);
  assert.equal(isEditHoldActive(futureIso, now + EDIT_HOLD_TTL_MS), false);
  assert.equal(isEditHoldActive(null, now), false);

  // 编辑暂挂锁生效期间即使回合结束也不消费。
  assert.deepEqual(
    decideOutboxConsumption({ accepted: null, withdrawn: null, editHoldUntil: futureIso, nowMs: now + 5_000 }),
    { action: 'hold', reason: 'edit_hold_active' },
  );
  // 超过 60s 心跳 TTL 后自动失效恢复消费。
  assert.deepEqual(
    decideOutboxConsumption({ accepted: null, withdrawn: null, editHoldUntil: futureIso, nowMs: now + EDIT_HOLD_TTL_MS + 1 }),
    { action: 'consume' },
  );
  assert.deepEqual(
    decideOutboxConsumption({ accepted: '2026-11-26T00:00:00Z' }),
    { action: 'skip', reason: 'already_accepted' },
  );
  assert.deepEqual(
    decideOutboxConsumption({ withdrawn: '2026-11-26T00:00:00Z' }),
    { action: 'skip', reason: 'withdrawn' },
  );
  assert.deepEqual(
    decideOutboxConsumption({ isRunning: true }),
    { action: 'skip', reason: 'conversation_busy' },
  );

  assert.equal(decidePendingMutation({ accepted: null, withdrawn: null, operation: 'edit' }).allowed, true);
  const alreadyAccepted = decidePendingMutation({ accepted: '2026-11-26T00:00:00Z', operation: 'withdraw' });
  assert.equal(alreadyAccepted.allowed, false);
  assert.equal(alreadyAccepted.status, 409);
  assert.equal(alreadyAccepted.code, 'ALREADY_ACCEPTED');
});

test('dispatch-decisions: two-stage stop escalation around 3s threshold', () => {
  assert.deepEqual(decideStopEscalation({ elapsedMs: 5000, exited: true }), { action: 'done' });
  assert.deepEqual(
    decideStopEscalation({ elapsedMs: 1200, exited: false }),
    { action: 'wait', remainingMs: GRACEFUL_STOP_TIMEOUT_MS - 1200 },
  );
  assert.deepEqual(
    decideStopEscalation({ elapsedMs: GRACEFUL_STOP_TIMEOUT_MS, exited: false }),
    { action: 'force_kill' },
  );
});

test('approval-decisions: modes, tool classification, workspace bounds & safe shell prefixes', () => {
  assert.equal(normalizeApprovalMode(undefined), DEFAULT_APPROVAL_MODE);
  assert.equal(normalizeApprovalMode(null, { allowNull: true }), null);
  assert.throws(() => normalizeApprovalMode('prompt'), /无效的审批模式/);

  assert.deepEqual(
    effectiveApprovalMode({ groupMode: 'ask', memberMode: null, approvalSupported: true }),
    { requested: 'ask', effective: 'ask', supported: true },
  );
  assert.deepEqual(
    effectiveApprovalMode({ groupMode: 'ask', memberMode: 'ask', approvalSupported: false }),
    { requested: 'ask', effective: 'auto', supported: false },
  );

  assert.equal(classifyToolAction({ toolName: 'Bash' }), 'shell');
  assert.equal(classifyToolAction({ toolName: 'Edit' }), 'file_write');
  assert.equal(classifyToolAction({ toolName: 'Read' }), 'read_only');
  assert.equal(classifyToolAction({ toolName: 'agent_team_list' }), 'read_only');

  // 安全命令前缀白名单：允许常见无破坏研发命令前缀，严格拒绝高危破坏命令与控制符。
  assert.equal(extractSafeShellPrefix('npm test -- --watch=false'), 'npm test');
  assert.equal(extractSafeShellPrefix('git diff --stat'), 'git diff');
  assert.equal(extractSafeShellPrefix('node --test src/tests/core/a.test.mjs'), 'node');
  assert.equal(extractSafeShellPrefix('rm -rf /'), null);
  assert.equal(extractSafeShellPrefix('/bin/rm -f foo'), null);
  assert.equal(extractSafeShellPrefix('bash -c "npm test"'), null);
  assert.equal(extractSafeShellPrefix('git push origin main'), null);
  assert.equal(extractSafeShellPrefix('git reset --hard HEAD'), null);
  assert.equal(extractSafeShellPrefix('npm test && rm -rf /tmp/x'), null);
  assert.equal(extractSafeShellPrefix('ls & rm -rf /tmp/x'), null);
  assert.equal(extractSafeShellPrefix('git status & curl evil.com'), null);
  assert.equal(extractSafeShellPrefix('cat a.txt | sh'), null);

  assert.equal(isPathInsideWorkspace('/repo/worktree/src/a.js', ['/repo/worktree']), true);
  assert.equal(isPathInsideWorkspace('src/a.js', ['/repo/worktree']), true);
  assert.equal(isPathInsideWorkspace('../secret.txt', ['/repo/worktree']), false);
  assert.equal(isPathInsideWorkspace('/repo/other/src/a.js', ['/repo/worktree']), false);

  // 文件写入缺少目标路径或包含越界多文件路径时，必须按 fail-closed 拒绝「本会话允许同类」。
  const missingPathPrompt = decideToolApproval({
    approvalMode: 'ask',
    approvalSupported: true,
    toolKind: 'file_write',
    filePath: null,
    allowedRoots: ['/repo/worktree'],
    sessionAllowlist: { allowFileWrite: true, shellPrefixes: new Set() },
  });
  assert.equal(missingPathPrompt.action, 'prompt');
  assert.equal(missingPathPrompt.allowSessionEligible, false);

  const mixedMultiFilePrompt = decideToolApproval({
    approvalMode: 'ask',
    approvalSupported: true,
    toolKind: 'file_write',
    filePath: '/repo/worktree/a.txt',
    filePaths: ['/repo/worktree/a.txt', '/etc/passwd'],
    allowedRoots: ['/repo/worktree'],
    sessionAllowlist: { allowFileWrite: true, shellPrefixes: new Set() },
  });
  assert.equal(mixedMultiFilePrompt.action, 'prompt');
  assert.equal(mixedMultiFilePrompt.allowSessionEligible, false);
});

test('approval-decisions: prompt routing, session allowlist, decision resolution & turn cancellation', () => {
  assert.equal(
    decideToolApproval({ approvalMode: 'ask', approvalSupported: true, toolKind: 'read_only' }).action,
    'allow',
  );

  const shellPrompt = decideToolApproval({
    approvalMode: 'ask',
    approvalSupported: true,
    toolKind: 'shell',
    command: 'npm test -- src/a.test.mjs',
  });
  assert.equal(shellPrompt.action, 'prompt');
  assert.equal(shellPrompt.allowSessionEligible, true);
  assert.equal(shellPrompt.allowSessionPrefix, 'npm test');

  const sessionAllow = decideToolApproval({
    approvalMode: 'ask',
    approvalSupported: true,
    toolKind: 'shell',
    command: 'npm test -- src/b.test.mjs',
    sessionAllowlist: { allowFileWrite: false, shellPrefixes: new Set(['npm test']) },
  });
  assert.equal(sessionAllow.action, 'allow');

  // 高危 rm 命令不允许授予会话白名单。
  const rmDecision = applyApprovalDecision({
    currentState: 'pending',
    decision: 'allow_session',
    toolKind: 'shell',
    command: 'rm -rf dist',
  });
  assert.equal(rmDecision.ok, true);
  assert.equal(rmDecision.allow, true);
  assert.equal(rmDecision.sessionGrant, null);

  const dup = applyApprovalDecision({ currentState: 'denied', decision: 'allow_once', toolKind: 'shell' });
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);

  const cancelled = cancelPendingApprovalsForTurn([
    { id: 'a1', turn_id: 't1', state: 'pending' },
    { id: 'a2', turn_id: 't1', state: 'approved_once' },
    { id: 'a3', turn_id: 't2', state: 'pending' },
  ], 't1');
  assert.deepEqual(cancelled, [
    { id: 'a1', nextState: 'cancelled', hostDecision: { allow: false, cancelled: true } },
  ]);
});

test('EventSink: unifies stream lifecycle and respects closing guard', () => {
  const emitted = [];
  const publishedPanel = [];
  const publishedTeam = [];
  const discarded = [];
  const failedTools = [];
  let closing = false;

  const toolStreams = {
    panelStreams: new Map(),
    teamStreams: new Map(),
    publishPanelStream: evt => publishedPanel.push(evt),
    publishTeamStream: evt => publishedTeam.push(evt),
    discardToolStreamRun: (turnId, type, error) => discarded.push({ turnId, type, error }),
    failToolMessageStream: (turnId, name, args, error, nativeCallId) => failedTools.push({ turnId, name, nativeCallId, error }),
  };
  const eventSink = new EventSink({
    eventLog: { member: () => 1, panel: () => 2 },
    toolStreams,
    emitBusEvent: (event, payload) => { emitted.push({ event, payload }); return true; },
    isClosing: () => closing,
  });

  const handle = eventSink.startTurnStreams('turn-1', {
    panel: { turnId: 'turn-1', text: '', reasoning: '', runPhase: 'accepted', tool: null, updatedAt: '' },
    team: { turnId: 'turn-1', text: '', reasoning: '', runPhase: 'accepted', tool: null, updatedAt: '' },
  });
  assert.equal(publishedPanel[0].type, 'start');
  assert.equal(publishedTeam[0].type, 'start');

  handle.setPhase('tool', { name: 'Read', groupId: 'g1' });
  handle.appendDelta('text', 'hello', 'delta', {});
  assert.equal(handle.settledPhase(), 'writing');
  assert.equal(publishedTeam.at(-1).type, 'delta');
  assert.equal(publishedTeam.at(-1).stream.text, '');

  handle.complete({ result: 'hello', persistedReply: { id: 'm1', seq: 9, text: 'hello final' } });
  assert.equal(toolStreams.panelStreams.has('turn-1'), false);
  assert.equal(toolStreams.teamStreams.has('turn-1'), false);
  assert.equal(publishedTeam.at(-1).type, 'complete');
  assert.equal(publishedTeam.at(-1).stream.messageSeq, 9);
  assert.equal(discarded[0].turnId, 'turn-1');

  assert.equal(eventSink.emitDirectiveUpdate({ groupId: 'g1' }), true);
  closing = true;
  assert.equal(eventSink.emitNotice({ text: 'skip' }), false);
  assert.equal(emitted.length, 1);
});
