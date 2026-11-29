import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BROWSER_MODES,
  buildHostCapabilitiesPayload,
  normalizeRuntimeCapabilitySpec,
} from '../../host-core/capabilities.mjs';
import {
  HOST_EVENT_TYPES,
  createHostEvent,
  isHostEventType,
} from '../../host-core/events.mjs';
import {
  TRANSITION_ACTIONS,
  evaluateSessionTransition,
  sameSessionConfiguration,
} from '../../host-core/transitions.mjs';
import {
  compareSemver,
  evaluateVersionGate,
  parseSemver,
} from '../../host-core/version-gate.mjs';
import { createJsonRpcStdioTransport } from '../../host-runtime/transports/json-rpc-stdio.mjs';
import { createHostEventIngestor } from '../../host-runtime/event-ingestor.mjs';
import { createManagedHostMonitor } from '../../host-runtime/monitor.mjs';
import { createHostSessionManager } from '../../host-runtime/session-manager.mjs';
import { createHostRegistry, wrapLegacyHost } from '../../host-runtime/registry.mjs';
import { createZcodeProtocol } from '../../drivers/zcode/protocol.mjs';

const hostCoreDir = fileURLToPath(new URL('../../host-core/', import.meta.url));

describe('host-core pure contracts', () => {
  test('host-core 全部模块保持零 I/O（不导入 fs/child_process/os/net）', () => {
    const files = readdirSync(hostCoreDir).filter(name => name.endsWith('.mjs'));
    assert.ok(files.length >= 8);
    for (const file of files) {
      const source = readFileSync(join(hostCoreDir, file), 'utf8');
      assert.doesNotMatch(source, /['"]node:(?:fs|child_process|os|net|http|https|dgram)['"]/, `${file} 不应引入 I/O 模块`);
    }
  });

  test('events 校验已知与未知事件类型并构造冻结事件', () => {
    assert.equal(HOST_EVENT_TYPES.includes('accepted'), true);
    assert.equal(isHostEventType('text_delta'), true);
    assert.equal(isHostEventType('unknown_event'), false);

    const event = createHostEvent('text_delta', { delta: 'hi', metadata: { blockIndex: 0 } });
    assert.deepEqual(event, { type: 'text_delta', delta: 'hi', metadata: { blockIndex: 0 } });
    assert.equal(Object.isFrozen(event), true);

    assert.throws(() => createHostEvent('bogus'), /未知宿主事件类型/);
    assert.throws(() => createHostEvent('accepted', []), /载荷必须是对象/);
  });

  test('6 维能力归一化与 /api/hosts 载荷向后兼容', () => {
    assert.deepEqual(BROWSER_MODES, ['native', 'mcp', 'unsupported']);
    const spec = normalizeRuntimeCapabilitySpec({
      browserMode: 'native',
      worktreeSupported: true,
      toolApprovalSupported: true,
      toolApprovalDetail: 'App-Server untrusted',
    });
    assert.equal(spec.browserMode, 'native');
    assert.equal(spec.worktreeSupported, true);
    assert.equal(spec.toolApprovalSupported, true);
    assert.equal(spec.toolApprovalReason, null);

    const payload = buildHostCapabilitiesPayload({
      runtimeSpec: spec,
      approvalSupported: false,
      approvalReason: '覆盖禁用原因',
    });
    assert.equal(payload.toolApprovalSupported, false);
    assert.equal(payload.toolApprovalReason, '覆盖禁用原因');
    assert.equal(payload.browserMode, 'native');
    assert.equal(payload.worktreeSupported, true);

    assert.throws(() => normalizeRuntimeCapabilitySpec({ browserMode: 'fake' }), /未知浏览器模式/);
  });

  test('transitions 对 reuse / reconfigure_in_place / require_reset / reject 给出确定性决策', () => {
    const sigA = JSON.stringify({ config: { a: 1, b: 2 }, tools: ['send', 'note'] });
    const sigB = JSON.stringify({ config: { b: 2, a: 1 }, tools: ['note', 'send'] });
    const sigChanged = JSON.stringify({ config: { a: 1, b: 3 }, tools: ['note', 'send'] });
    assert.equal(sameSessionConfiguration(sigA, sigB), true);
    assert.equal(sameSessionConfiguration(sigA, sigChanged), false);
    assert.equal(sameSessionConfiguration('bad-json', sigB), false);

    assert.equal(
      evaluateSessionTransition({
        endpoint: { session: null },
        policy: { mode: 'workspace-write', allowShell: false },
        rules: { requiresShellForProject: true },
      }).action,
      TRANSITION_ACTIONS.REJECT,
    );

    assert.equal(
      evaluateSessionTransition({
        endpoint: { session: 's1' },
        policy: { mode: 'workspace-write', access: 'workspace-write' },
        attachments: [{ id: 'a1' }],
        rules: { supportsAttachments: false },
      }).action,
      TRANSITION_ACTIONS.REJECT,
    );

    assert.equal(
      evaluateSessionTransition({
        endpoint: { session: 's1' },
        policy: { mode: 'workspace-write', allowShell: true },
        previousPolicy: { signature: sigA },
        nextSignature: sigChanged,
        rules: { enforceImmutableSignature: true },
      }).action,
      TRANSITION_ACTIONS.REQUIRE_RESET,
    );

    assert.equal(
      evaluateSessionTransition({
        endpoint: { session: 's1' },
        policy: { mode: 'workspace-write', allowShell: true },
        previousPolicy: { signature: sigA },
        nextSignature: sigB,
        rules: { enforceImmutableSignature: true, supportsInPlaceModelOverride: true },
      }).action,
      TRANSITION_ACTIONS.RECONFIGURE_IN_PLACE,
    );

    assert.equal(
      evaluateSessionTransition({
        endpoint: { session: null },
        policy: { mode: 'communication' },
      }).action,
      TRANSITION_ACTIONS.REUSE,
    );
  });

  test('version-gate 正确解析各宿主 SemVer 输出并判定 ok / warn / unsupported / unknown', () => {
    assert.equal(parseSemver('codex-cli 0.158.0')?.version, '0.158.0');
    assert.equal(parseSemver('2.1.316 (Claude Code)')?.version, '2.1.316');
    assert.equal(parseSemver('dsh 0.2.2-rc.1')?.version, '0.2.2-rc.1');
    assert.equal(parseSemver('no version here'), null);

    assert.equal(compareSemver('0.2.2-rc.1', '0.2.2'), -1);
    assert.equal(compareSemver('0.158.0', '0.150.0'), 1);

    const gate = { minSupported: '0.150.0', recommended: '0.158.0' };
    assert.equal(evaluateVersionGate('codex-cli 0.158.0', gate).status, 'ok');
    assert.equal(evaluateVersionGate('codex-cli 0.155.0', gate).status, 'warn');
    assert.equal(evaluateVersionGate('codex-cli 0.140.0', gate).status, 'unsupported');
    assert.equal(evaluateVersionGate('mystery cli', gate).status, 'unknown');
  });
});

describe('host-runtime transports and control plane', () => {
  test('JsonRpcStdioTransport 支持 request/response、双向服务端请求、通知、超时与崩溃清理', async () => {
    const serverScript = [
      'const rl = require("readline").createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "echo") {',
      '    process.stdout.write(JSON.stringify({ method: "note/tick", params: { n: 1 } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true, got: msg.params } }) + "\\n");',
      '  } else if (msg.method === "ask_client") {',
      '    process.stdout.write(JSON.stringify({ id: 9001, method: "client/approve", params: { tool: "bash" } }) + "\\n");',
      '    rl.once("line", replyLine => {',
      '      const reply = JSON.parse(replyLine);',
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: { reply: reply.result } }) + "\\n");',
      '    });',
      '  } else if (msg.method === "hang") {',
      '    // intentionally never respond',
      '  } else if (msg.method === "crash") {',
      '    process.stderr.write("fatal boom\\n");',
      '    process.exit(2);',
      '  }',
      '});',
    ].join('\n');

    const notifications = [];
    const transport = createJsonRpcStdioTransport({
      command: process.execPath,
      args: ['-e', serverScript],
      onNotification: row => notifications.push(row),
      onRequest: async (method, params) => {
        if (method === 'client/approve') return { decision: 'allow', tool: params.tool };
        return { __jsonRpcError: { code: -32601, message: 'Unknown' } };
      },
    });

    try {
      const echoed = await transport.request('echo', { hello: 'world' }, { timeout: 3000 });
      assert.deepEqual(echoed, { ok: true, got: { hello: 'world' } });
      assert.equal(notifications.some(row => row.method === 'note/tick'), true);

      const asked = await transport.request('ask_client', {}, { timeout: 3000 });
      assert.deepEqual(asked, { reply: { decision: 'allow', tool: 'bash' } });

      await assert.rejects(
        () => transport.request('hang', {}, { timeout: 60, runtimeUnknownOnTimeout: true }),
        err => err.runtimeUnknown === true && /超时/.test(err.message),
      );

      await assert.rejects(
        () => transport.request('crash', {}, { timeout: 3000 }),
        err => /fatal boom/.test(err.message),
      );
    } finally {
      await transport.stop().catch(() => {});
    }
  });

  test('HostEventIngestor 严格守住 accepted 前不落盘 session 的纪律并投影全部事件', () => {
    const calls = {
      accepted: 0,
      sessions: [],
      nativeTurns: [],
      texts: [],
      reasonings: [],
      toolDeltas: [],
      models: [],
      selections: [],
      policies: [],
      telemetries: [],
      raws: [],
    };
    const ingestor = createHostEventIngestor({
      onAccepted: () => { calls.accepted += 1; },
      onSession: id => calls.sessions.push(id),
      onNativeTurn: ref => calls.nativeTurns.push(ref),
      onTextDelta: (delta, metadata) => calls.texts.push([delta, metadata]),
      onReasoningDelta: (delta, metadata) => calls.reasonings.push([delta, metadata]),
      onToolCallDelta: payload => calls.toolDeltas.push(payload),
      onModel: obs => calls.models.push(obs),
      onSelection: sel => calls.selections.push(sel),
      onPolicy: obs => calls.policies.push(obs),
      onTelemetry: obs => calls.telemetries.push(obs),
      onEvent: raw => calls.raws.push(raw),
    });

    // accepted 前上报 session：暂存不提交
    ingestor.ingest(createHostEvent('session', { sessionId: 'sess-pending' }));
    assert.deepEqual(calls.sessions, []);
    assert.equal(ingestor.currentSession(), 'sess-pending');
    assert.equal(ingestor.isAccepted(), false);

    // 正式 accepted 后立即提交且去重
    ingestor.ingest(createHostEvent('accepted'));
    assert.equal(calls.accepted, 1);
    assert.deepEqual(calls.sessions, ['sess-pending']);

    // accepted 之后的新 session 立即提交；同值不重复提交
    ingestor.ingest(createHostEvent('session', { sessionId: 'sess-pending' }));
    ingestor.ingest(createHostEvent('session', { sessionId: 'sess-2' }));
    assert.deepEqual(calls.sessions, ['sess-pending', 'sess-2']);

    const legacy = ingestor.toLegacyCallbacks();
    legacy.onNativeTurn('t1');
    legacy.onTextDelta('A', { idx: 1 });
    legacy.onReasoningDelta('R', { idx: 2 });
    legacy.onToolCallDelta({ name: 'send' });
    legacy.onModel({ model: 'gpt-5' });
    legacy.onSelection({ model: 'gpt-5' });
    legacy.onPolicy({ signature: 'sig' });
    legacy.onTelemetry({ source: 'test' });
    legacy.onEvent({ type: 'ping' });

    assert.deepEqual(calls.nativeTurns, ['t1']);
    assert.deepEqual(calls.texts, [['A', { idx: 1 }]]);
    assert.deepEqual(calls.reasonings, [['R', { idx: 2 }]]);
    assert.deepEqual(calls.toolDeltas, [{ name: 'send' }]);
    assert.deepEqual(calls.models, [{ model: 'gpt-5' }]);
    assert.deepEqual(calls.selections, [{ model: 'gpt-5' }]);
    assert.deepEqual(calls.policies, [{ signature: 'sig' }]);
    assert.deepEqual(calls.telemetries, [{ source: 'test' }]);
    assert.deepEqual(calls.raws, [{ type: 'ping' }]);
  });

  test('ManagedHostMonitor 支持版本门禁告警/拦截、单飞探活去重与取消', async () => {
    let mockVersionOut = 'tool-cli 0.9.0';
    let probeCalls = 0;
    let resolveProbe;
    let notifyProbeStarted;
    const monitor = createManagedHostMonitor({
      adapter: 'mock',
      configuredCommand: 'mock',
      setCommand: () => {},
      versionGate: { minSupported: '1.0.0', recommended: '1.2.0' },
      runtimeCapabilitySpec: { browserMode: 'mcp', toolApprovalSupported: true },
      lifecycleOptions: {
        locate: () => '/usr/local/bin/mock',
        run: async () => mockVersionOut,
      },
      probe: signal => new Promise((resolve, reject) => {
        probeCalls += 1;
        resolveProbe = resolve;
        notifyProbeStarted?.();
        signal.addEventListener('abort', () => reject(new Error('检测已取消')), { once: true });
      }),
    });

    const unsupported = await monitor.checkStatus();
    assert.equal(unsupported.status, 'error');
    assert.equal(unsupported.version, '0.9.0');
    assert.equal(unsupported.versionStatus, 'unsupported');
    // 版本不兼容时 probeConnection 直接阻断，不触发真实探活
    const blockedProbe = await monitor.probeConnection();
    assert.equal(blockedProbe.status, 'error');
    assert.equal(probeCalls, 0);

    mockVersionOut = 'tool-cli 1.1.0';
    const warned = await monitor.checkStatus();
    assert.equal(warned.status, 'available');
    assert.equal(warned.versionStatus, 'warn');
    assert.ok(warned.versionWarning);

    // 并发 probeConnection 单飞去重 + cancelProbe
    const started = new Promise(resolve => { notifyProbeStarted = resolve; });
    const p1 = monitor.probeConnection();
    const p2 = monitor.probeConnection();
    assert.equal(p1, p2);
    assert.equal(monitor.connectionStatus().status, 'checking');
    await started;
    await monitor.cancelProbe();
    const cancelled = await p1;
    assert.equal(cancelled.status, 'error');
    assert.equal(probeCalls, 1);

    // 正常探活通过并携带版本信息
    mockVersionOut = 'tool-cli 1.3.0';
    const p3 = monitor.probeConnection();
    setTimeout(() => resolveProbe?.(), 10);
    const okProbe = await p3;
    assert.equal(okProbe.status, 'available');
    assert.equal(okProbe.version, '1.3.0');
    assert.equal(okProbe.versionStatus, 'ok');
    assert.equal(monitor.capabilitiesPayload().browserMode, 'mcp');
  });

  test('HostSessionManager 支持礼貌窗口内结束、超时升级 forceStop 与 closeAll', async () => {
    let forceCount = 0;
    let closedCount = 0;
    let cancelledCount = 0;
    const manager = createHostSessionManager({ defaultGraceMs: 40 });
    manager.register('codex', {
      async forceStop() { forceCount += 1; },
      async cancelProbe() { cancelledCount += 1; },
      async close() { closedCount += 1; },
    });

    // 窗口内正常退出不触发 forceStop
    const fast = await manager.stopWithGrace('codex', {
      abort: () => {},
      done: Promise.resolve(),
      graceMs: 100,
    });
    assert.deepEqual(fast, { forced: false });
    assert.equal(forceCount, 0);

    // 超时后触发 forceStop 并等待 done 收尾
    let finishTurn;
    const stuckDone = new Promise(resolve => { finishTurn = resolve; });
    const forced = await manager.stopWithGrace('codex', {
      abort: () => {},
      done: stuckDone,
      graceMs: 25,
      onForceStop: () => finishTurn('killed'),
    });
    assert.deepEqual(forced, { forced: true });
    assert.equal(forceCount, 1);

    await manager.closeAll();
    assert.equal(cancelledCount, 1);
    assert.equal(closedCount, 1);
  });

  test('HostRegistry / wrapLegacyHost 自动桥接旧格式外部宿主为 runTurn(emitEvent)', async () => {
    const legacy = {
      approvalSupported: false,
      approvalReason: '外部只读演示',
      async run(ctx) {
        ctx.onSession('ext-s1');
        ctx.onTextDelta('hello ');
        const toolResult = await ctx.onTool('send', { text: 'yo' });
        const verdict = await ctx.onApprovalRequest({ toolName: 'bash' });
        ctx.onAccepted();
        return `${toolResult.ok}:${verdict.allow}`;
      },
    };
    const registry = createHostRegistry({ hosts: new Map([['custom-ext', legacy]]) });
    const bridged = registry.get('custom-ext');
    assert.equal(bridged.__legacyHostBridge, true);
    assert.equal(bridged.approvalSupported, false);
    assert.equal(wrapLegacyHost('custom-ext', legacy).__legacyHostBridge, true);

    const events = [];
    const output = await bridged.runTurn({
      prompt: 'hi',
      emitEvent: event => events.push(event),
      onTool: async () => ({ ok: true }),
      onApprovalRequest: async () => ({ allow: false }),
    });
    assert.equal(output, 'true:false');
    assert.deepEqual(events.map(e => e.type), ['session', 'text_delta', 'accepted']);

    // 类实例形式外部宿主应保留原型方法
    class ClassLegacyHost {
      async run(ctx) { ctx.onAccepted(); return this.marker(); }
      marker() { return 'proto-ok'; }
    }
    const classWrapped = wrapLegacyHost('class-ext', new ClassLegacyHost());
    assert.equal(await classWrapped.runTurn({ emitEvent: () => {} }), 'proto-ok');
  });

  test('证伪加固：stop 后 request 立即拒绝、ZCode 未 await ready 停机不触发 UnhandledRejection、并发 checkStatus 不串扰', async () => {
    const transport = createJsonRpcStdioTransport({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000);'],
    });
    await transport.stop();
    await assert.rejects(() => transport.request('ping', {}), /(?:传输已关闭|JSON-RPC 宿主退出)/);

    const zcode = createZcodeProtocol({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000);'],
    });
    await zcode.stop();
    await assert.rejects(() => zcode.ready, /已停止/);

    // 并发 checkStatus + non-Error probe 拒绝 + cancel 后新 probe 不复用已取消 promise
    let probeIndex = 0;
    const monitor = createManagedHostMonitor({
      adapter: 'mock2',
      configuredCommand: 'mock2',
      setCommand: () => {},
      versionGate: { minSupported: '1.0.0' },
      lifecycleOptions: {
        locate: () => '/usr/local/bin/mock2',
        run: async () => 'mock2 1.2.3',
      },
      probe: async signal => {
        probeIndex += 1;
        if (probeIndex === 1) {
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject('string-abort'), { once: true }));
        }
      },
    });
    const [c1, c2] = await Promise.all([monitor.checkStatus(), monitor.checkStatus()]);
    assert.equal(c1.version, '1.2.3');
    assert.equal(c2.version, '1.2.3');

    const cancelledProbe = monitor.probeConnection();
    await new Promise(resolve => setTimeout(resolve, 10));
    await monitor.cancelProbe();
    const firstResult = await cancelledProbe;
    assert.equal(firstResult.status, 'error');
    assert.equal(firstResult.reason, 'string-abort');

    const freshProbe = await monitor.probeConnection();
    assert.equal(freshProbe.status, 'available');
  });
});
