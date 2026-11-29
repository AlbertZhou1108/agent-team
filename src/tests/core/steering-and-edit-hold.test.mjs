import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../../server.mjs';
import { createCodexHost } from '../../drivers/codex/index.mjs';
import { createTestGroup } from '../support/fixture.mjs';
import { homeWorkbench } from '../../productivity.mjs';

async function until(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timeout');
}

function makeFakeHost({ onRun, supportsForceStop = true } = {}) {
  const calls = [];
  const host = {
    calls,
    async listModels() {
      return {
        version: 1,
        host: 'fake',
        source: 'test',
        defaultModel: 'fake-model',
        reasoningEfforts: [{ id: 'low', label: 'low' }],
        models: [{
          id: 'fake-model',
          key: 'fake-model',
          label: 'Fake Model',
          provider: 'fake',
          reasoningEfforts: [{ id: 'low', label: 'low' }],
          defaultReasoningEffort: 'low',
          isDefault: true,
        }],
      };
    },
    async run(context) {
      context.onSession(context.endpoint.session ?? context.endpoint.id);
      if (context.endpoint.context === 'profile') {
        await context.onTool('profile_set', { text: 'ready' });
        context.onAccepted();
        return '';
      }
      calls.push(context);
      if (onRun) return onRun(context);
      context.onAccepted();
      return 'done';
    },
    ...(supportsForceStop ? { async forceStop() {} } : {}),
  };
  return host;
}

describe('steering-and-edit-hold', () => {
  test('GET/PUT /api/settings/dispatch persists global defaultSendMode and validates input', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-settings-'));
    const server = await startServer({ directory, hosts: new Map([['fake', makeFakeHost()]]) });
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    const initial = await (await fetch(new URL('/api/settings/dispatch', server.url))).json();
    assert.equal(initial.defaultSendMode, 'queue');

    const bad = await fetch(new URL('/api/settings/dispatch', server.url), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultSendMode: 'invalid' }),
    });
    assert.equal(bad.status, 400);

    const updatedRes = await fetch(new URL('/api/settings/dispatch', server.url), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultSendMode: 'interrupt' }),
    });
    assert.equal(updatedRes.status, 200);
    const updated = await updatedRes.json();
    assert.equal(updated.defaultSendMode, 'interrupt');
    assert.ok(updated.updated);

    const reloaded = await (await fetch(new URL('/api/settings/dispatch', server.url))).json();
    assert.equal(reloaded.defaultSendMode, 'interrupt');
  });

  test('team queue enforces max 1 pending directive, Edit Hold blocks premature consumption, and inline edit updates delivered prompt', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'team-edit-hold-'));
    const releases = [];
    const prompts = [];
    const host = makeFakeHost({
      onRun: async context => {
        prompts.push(context.prompt);
        context.onAccepted();
        await new Promise(resolve => {
          releases.push(resolve);
          context.signal.addEventListener('abort', resolve, { once: true });
        });
        return `reply:${prompts.length}`;
      },
    });
    const server = await startServer({ directory, hosts: new Map([['fake', host]]) });
    t.after(async () => {
      for (const release of releases) release();
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    const group = createTestGroup(server.bus, {
      name: 'steer-team',
      workspace: directory,
      lead: { name: 'Lead', host: 'fake' },
    });
    await until(() => !server.bus.running.size);

    const post = (path, method = 'POST', body) => fetch(new URL(path, server.url), {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    // 启动第一条指令并停在 running 状态。
    const d1 = await (await post(`/api/teams/${group.id}/directives`, 'POST', {
      text: '第一条任务',
      operationId: 'op-1',
      controllerId: group.lead,
    })).json();
    assert.ok(d1.messageId);
    await until(() => releases.length === 1);

    // 已经开始执行（accepted）后不可再编辑。
    const staleEdit = await post(`/api/teams/${group.id}/pending-directive`, 'PATCH', {
      messageId: d1.messageId,
      text: '不应成功',
    });
    assert.equal(staleEdit.status, 409);
    assert.equal((await staleEdit.json()).code, 'ALREADY_ACCEPTED');

    // 发送第二条进入唯一排队槽。
    const d2Res = await post(`/api/teams/${group.id}/directives`, 'POST', {
      text: '第二条初稿',
      operationId: 'op-2',
      controllerId: group.lead,
    });
    assert.equal(d2Res.status, 200);
    const d2 = await d2Res.json();

    // 已存在 1 条排队指令时再发第三条被 409 PENDING_DIRECTIVE_EXISTS 拒绝。
    const d3Res = await post(`/api/teams/${group.id}/directives`, 'POST', {
      text: '第三条越界',
      operationId: 'op-3',
      controllerId: group.lead,
    });
    assert.equal(d3Res.status, 409);
    assert.equal((await d3Res.json()).code, 'PENDING_DIRECTIVE_EXISTS');

    // 对第二条加 Edit Hold 暂挂锁。
    const heldRes = await post(`/api/teams/${group.id}/pending-directive/hold`, 'POST', { messageId: d2.messageId });
    assert.equal(heldRes.status, 200);
    const heldBody = await heldRes.json();
    assert.equal(heldBody.pending.messageId, d2.messageId);
    assert.equal(heldBody.pending.isEditing, true);

    // 第一条回合在编辑期间结束：因为 Edit Hold 生效，第二条绝不能被消费！
    releases[0]();
    await until(() => !server.bus.running.size);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(prompts.length, 1, 'Edit Hold 期间结束回合不得误消费排队指令');

    // 保存编辑：原子改写文本、清锁并立即唤醒派发第二条。
    const editedRes = await post(`/api/teams/${group.id}/pending-directive`, 'PATCH', {
      messageId: d2.messageId,
      text: '第二条修改稿',
    });
    assert.equal(editedRes.status, 200);
    await until(() => prompts.length === 2);
    assert.match(prompts[1], /第二条修改稿/);
    assert.doesNotMatch(prompts[1], /第二条初稿/);

    const feed = await (await fetch(new URL(`/api/messages?group=${group.id}&latest=1`, server.url))).json();
    assert.equal(feed.find(m => m.id === d2.messageId).text, '第二条修改稿');
    releases[1]();
    await until(() => !server.bus.running.size);
  });

  test('withdrawing a pending team directive hides it from feeds and audit history retains seq', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'team-withdraw-'));
    const releases = [];
    const host = makeFakeHost({
      onRun: async context => {
        context.onAccepted();
        await new Promise(resolve => {
          releases.push(resolve);
          context.signal.addEventListener('abort', resolve, { once: true });
        });
        return 'ok';
      },
    });
    const server = await startServer({ directory, hosts: new Map([['fake', host]]) });
    t.after(async () => {
      for (const release of releases) release();
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    const group = createTestGroup(server.bus, {
      name: 'withdraw-team',
      workspace: directory,
      lead: { name: 'Lead', host: 'fake' },
    });
    await until(() => !server.bus.running.size);

    await fetch(new URL(`/api/teams/${group.id}/directives`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '运行中', operationId: 'w-1', controllerId: group.lead }),
    });
    await until(() => releases.length === 1);

    const queued = await (await fetch(new URL(`/api/teams/${group.id}/directives`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '将被撤回的指令', operationId: 'w-2', controllerId: group.lead }),
    })).json();

    const withdrawRes = await fetch(new URL(`/api/teams/${group.id}/pending-directive`, server.url), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: queued.messageId }),
    });
    assert.equal(withdrawRes.status, 200);

    // 撤回后消息流隐藏，但保留 seq 且可发下一条新指令。
    const feed = await (await fetch(new URL(`/api/messages?group=${group.id}&latest=1`, server.url))).json();
    assert.equal(feed.some(m => m.id === queued.messageId), false);
    const dbRow = server.bus.store.get('SELECT seq,withdrawn FROM messages WHERE id=?', queued.messageId);
    assert.equal(dbRow.seq, queued.seq);
    assert.ok(dbRow.withdrawn);

    // 审计事件落库。
    const audit = server.bus.store.get("SELECT event FROM history WHERE event LIKE '%framework.directive_withdrawn%'");
    assert.ok(audit);

    // 撤回后解除唯一排队占位，可继续发送。
    const queuedAgain = await fetch(new URL(`/api/teams/${group.id}/directives`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '撤回后的新指令', operationId: 'w-3', controllerId: group.lead }),
    });
    assert.equal(queuedAgain.status, 200);

    // 对该新排队项触发插队打断执行，立即停掉旧回合并发出新指令。
    const interruptRes = await fetch(new URL(`/api/teams/${group.id}/pending-directive/interrupt`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(interruptRes.status, 200);
    await until(() => releases.length === 2);
    releases[1]();
    await until(() => !server.bus.running.size);
  });

  test('Panel private chat shares queue, single-pending 409 lock, Edit Hold, edit, withdraw and interrupt', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'panel-steering-'));
    const releases = [];
    const prompts = [];
    const host = makeFakeHost({
      onRun: async context => {
        prompts.push(context.prompt);
        context.onAccepted();
        await new Promise(resolve => {
          releases.push(resolve);
          context.signal.addEventListener('abort', resolve, { once: true });
        });
        return `panel-reply-${prompts.length}`;
      },
    });
    const server = await startServer({ directory, hosts: new Map([['fake', host]]) });
    t.after(async () => {
      for (const release of releases) release();
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    await server.bus.createPanelAgent({
      name: 'Panel',
      host: 'fake',
      model: 'fake-model',
      reasoning_effort: 'low',
    });

    // async:true 启动第一条私聊回合应立即返回 running，随后可直接发第二条入队。
    const p1Res = await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第一条私聊', async: true }),
    });
    assert.equal(p1Res.status, 200);
    const p1Body = await p1Res.json();
    assert.equal(p1Body.status, 'running');
    assert.equal(p1Body.reply, null);
    await until(() => releases.length === 1);

    // 运行中发第二条：不再报「正在运行」，而是进入排队。
    const p2Res = await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第二条私聊初稿' }),
    });
    assert.equal(p2Res.status, 200);
    const p2 = await p2Res.json();
    assert.equal(p2.status, 'queued');

    // 已存在 1 条待投递私聊时发第三条返回 409 PENDING_DIRECTIVE_EXISTS。
    const p3Res = await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第三条被锁' }),
    });
    assert.equal(p3Res.status, 409);
    assert.equal((await p3Res.json()).code, 'PENDING_DIRECTIVE_EXISTS');

    // Edit Hold + 释放 + 修改文本。
    const holdRes = await fetch(new URL('/api/panel-agent/pending-directive/hold', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: p2.message.id }),
    });
    assert.equal(holdRes.status, 200);
    releases[0]();
    await until(() => !server.bus.running.size);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(prompts.length, 1, '私聊 Edit Hold 期间不得误消费');

    const editRes = await fetch(new URL('/api/panel-agent/pending-directive', server.url), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: p2.message.id, text: '第二条私聊终稿' }),
    });
    assert.equal(editRes.status, 200);
    await until(() => prompts.length === 2);
    assert.equal(prompts[1], '第二条私聊终稿');

    // 再入队一条并撤回。
    const p4 = await (await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '私聊待撤回' }),
    })).json();
    const delRes = await fetch(new URL('/api/panel-agent/pending-directive', server.url), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: p4.message.id }),
    });
    assert.equal(delRes.status, 200);
    const records = await (await fetch(new URL('/api/panel-agent/records', server.url))).json();
    assert.equal(records.messages.some(m => m.id === p4.message.id), false);

    // 入队一条并在当前运行中直接按插队打断。
    const p5 = await (await fetch(new URL('/api/panel-agent/messages', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '私聊插队打断' }),
    })).json();
    const intRes = await fetch(new URL('/api/panel-agent/pending-directive/interrupt', server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: p5.message.id }),
    });
    assert.equal(intRes.status, 200);
    await until(() => prompts.length === 3);
    assert.equal(prompts[2], '私聊插队打断');
    releases[2]();
    await until(() => !server.bus.running.size);
  });

  test('two-stage active stop escalates Codex app-server after grace timeout without unknown state and resumes same threadId', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'codex-force-stop-'));
    const logPath = join(directory, 'codex-mock.log');
    const mockScript = join(directory, 'fake-codex.mjs');
    writeFileSync(mockScript, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const log = entry => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
let turnCounter = 0;
let resumed = false;

// 忽略 SIGTERM 只有在第二阶段 SIGKILL 才退出，或快速退出于 SIGTERM（stopHost 会传 TERM 再 KILL）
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
        data: [{
          id: 'gpt-5',
          displayName: 'GPT-5',
          description: 'Mock GPT-5',
          isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'balanced' }],
        }],
        nextCursor: null,
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'thread/start') {
    log({ op: 'thread/start', pid: process.pid });
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id: 'thread-sticky-1' }, model: 'gpt-5', modelProvider: 'openai', reasoningEffort: 'medium' },
    }) + '\\n');
    return;
  }
  if (msg.method === 'thread/resume') {
    resumed = true;
    log({ op: 'thread/resume', threadId: msg.params.threadId, pid: process.pid });
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: { thread: { id: msg.params.threadId }, model: 'gpt-5', modelProvider: 'openai', reasoningEffort: 'medium' },
    }) + '\\n');
    return;
  }
  if (msg.method === 'turn/start') {
    const id = 'native-turn-' + (++turnCounter);
    log({ op: 'turn/start', resumed, threadId: msg.params.threadId, pid: process.pid });
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id } } }) + '\\n');
    if (resumed) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          method: 'item/completed',
          params: { threadId: msg.params.threadId, item: { type: 'agentMessage', text: 'resumed-ok' } },
        }) + '\\n');
        process.stdout.write(JSON.stringify({
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id, status: 'completed', durationMs: 10 } },
        }) + '\\n');
      }, 20);
    }
    return;
  }
  if (msg.method === 'turn/interrupt') {
    // 故意忽略礼貌中断请求，验证两段式超时强杀兜底！
    log({ op: 'turn/interrupt-ignored', pid: process.pid });
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`);
    chmodSync(mockScript, 0o755);

    const codex = createCodexHost({ command: mockScript });
    const server = await startServer({ directory, hosts: new Map([['codex', codex]]) });
    server.bus.gracefulStopTimeoutMs = 80;
    t.after(async () => {
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    await server.bus.createPanelAgent({
      name: 'CodexPanel',
      host: 'codex',
      model: 'gpt-5',
      reasoning_effort: 'medium',
    });

    // 第一轮：触发 app-server thread/start 并在 turn/start 后卡住。
    const firstTurnPromise = server.bus.panelPrivateTurn({ text: 'hang on turn 1' });
    firstTurnPromise.catch(() => {});
    await until(() => server.bus.store.all("SELECT * FROM turns WHERE state='running'").length === 1);
    await until(() => {
      const turn = server.bus.store.get("SELECT session FROM turns WHERE state='running' LIMIT 1");
      const conv = server.bus.store.get("SELECT session FROM conversations WHERE context='private' LIMIT 1");
      return turn?.session === 'thread-sticky-1' && conv?.session === 'thread-sticky-1';
    });

    // 主动停止：先等 80ms 礼貌中断被忽略，再触发 stopHost 强杀 app-server，回合必须落 cancelled 而非 unknown！
    await server.bus.stopPanel();
    await assert.rejects(firstTurnPromise, /强制停止/);
    await until(() => !server.bus.running.size);

    const unknownTurns = server.bus.store.all("SELECT * FROM turns WHERE state='unknown'");
    assert.equal(unknownTurns.length, 0, '两段式主动停机强杀不应进入 unknown 待核实态');
    const cancelledTurn = server.bus.store.get("SELECT state,session FROM turns ORDER BY created DESC LIMIT 1");
    assert.equal(cancelledTurn.state, 'cancelled');
    assert.equal(cancelledTurn.session, 'thread-sticky-1');

    // 第二轮：自动重新拉起新的 app-server 并用原 threadId 调 thread/resume 续接！
    const second = await server.bus.panelPrivateTurn({ text: 'resume after force stop' });
    assert.equal(second.result, 'resumed-ok');
    assert.equal(second.reply.text, 'resumed-ok');
  });

  test('withdrawn directives stay hidden from agent information, search, workbench waiting and archive snapshots', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'withdrawn-readers-'));
    let releaseFirst = null;
    const host = makeFakeHost({
      onRun: async context => {
        context.onAccepted();
        if (context.prompt.includes('blocker')) {
          await new Promise(resolve => { releaseFirst = resolve; });
        }
        return 'ok';
      },
    });
    const server = await startServer({ directory, hosts: new Map([['fake', host]]) });
    t.after(async () => {
      releaseFirst?.();
      await server.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    const group = createTestGroup(server.bus, {
      name: 'WithdrawnFilterGroup',
      workspace: directory,
      lead: { name: 'Lead', host: 'fake' },
    });
    await until(() => !server.bus.running.size);

    await fetch(new URL(`/api/teams/${group.id}/directives`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'blocker turn', operationId: 'op-blocker', controllerId: group.lead }),
    });
    await until(() => typeof releaseFirst === 'function');

    const queued = await (await fetch(new URL(`/api/teams/${group.id}/directives`, server.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'secret withdrawn text', operationId: 'op-withdraw', controllerId: group.lead }),
    })).json();
    const delRes = await fetch(new URL(`/api/teams/${group.id}/pending-directive`, server.url), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: queued.messageId }),
    });
    assert.equal(delRes.status, 200);

    // 1. Agent read tools must NOT see withdrawn messages.
    const listed = server.bus.information.listMessages({ groupId: group.id });
    assert.equal(listed.messages.some(m => m.id === queued.messageId), false);
    assert.throws(() => server.bus.information.readBody({ groupId: group.id, messageId: queued.messageId }), /不存在|已被删除/);

    // 2. Search and Home Workbench waiting (even with threshold=0) must NOT surface withdrawn directives.
    const searchRes = await (await fetch(new URL('/api/search?q=secret%20withdrawn', server.url))).json();
    assert.equal(searchRes.some(r => r.id === queued.messageId), false);
    const workbench = homeWorkbench(server.bus, { waitingThresholdMs: 0, now: Date.now() + 3600_000 });
    assert.equal(workbench.waiting.some(w => w.id === queued.messageId), false);

    // Finish blocker turn, then verify archive snapshot excludes withdrawn message.
    releaseFirst();
    await until(() => !server.bus.running.size);
    await server.bus.archiveGroup(group.id);
    const snap = server.bus.archiveSnapshot(group.id);
    assert.equal(snap.facts.messages.some(m => m.id === queued.messageId), false);
  });
});
