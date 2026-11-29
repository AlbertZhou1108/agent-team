import { randomUUID } from 'node:crypto';
import { toolsFor } from './tools/registry.mjs';
import { CONTEXT_SCHEMA_VERSION } from './information.mjs';
import { legacyGroupDeliveryPrompt, legacyPanelDeliveryPrompt } from './prompts.mjs';
import { assertWorktreeUsable } from './workspace/worktree.mjs';
import { GRACEFUL_STOP_TIMEOUT_MS, decideOutboxConsumption, decideStopEscalation } from './core/dispatch-decisions.mjs';
import { effectiveApprovalMode } from './core/approval-decisions.mjs';
import * as messagesAgg from './aggregates/messages.mjs';
import * as turnsAgg from './aggregates/turns.mjs';
import * as conversationsAgg from './aggregates/conversations.mjs';
import * as teamsAgg from './aggregates/teams.mjs';
import * as externalAgg from './aggregates/external-control.mjs';
import * as panelAgg from './aggregates/panel.mjs';

// 消息调度:outbox 与待处理消息的投递循环、成员回合执行与会话重建。
// 本模块不反向依赖 Bus;跨职责调用经 bus 引用。

export class MessageDispatch {
  constructor(bus) {
    this.bus = bus;
    // 异步复核 / 能力快照构造尚未进 running 前,阻止重复 pump() 对同一 outbox 行二次投递。
    this.inFlightEntries = new Set();
    this.startingConversations = new Map();
    this.editHoldTimers = new Map();
  }
  clearEditHoldTimer(entryId) {
    const existing = this.editHoldTimers.get(entryId);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.editHoldTimers.delete(entryId);
  }
  clearEditHoldTimers() {
    for (const entry of this.editHoldTimers.values()) clearTimeout(entry.timer);
    this.editHoldTimers.clear();
  }
  scheduleEditHoldWake(entryId, editHoldUntil) {
    const existing = this.editHoldTimers.get(entryId);
    if (existing?.until === editHoldUntil) return;
    this.clearEditHoldTimer(entryId);
    const targetMs = Date.parse(String(editHoldUntil ?? ''));
    if (!Number.isFinite(targetMs)) return;
    const delay = Math.max(25, targetMs - Date.now() + 25);
    const timer = setTimeout(() => {
      this.editHoldTimers.delete(entryId);
      if (!this.bus.closing) this.pump();
    }, delay);
    timer.unref?.();
    this.editHoldTimers.set(entryId, { timer, until: editHoldUntil });
  }
  resolveOutboxWithdrawn(conversation, entry) {
    let payload;
    try { payload = JSON.parse(entry.payload); } catch { return null; }
    if (conversation.owner_kind === 'panel_agent' && conversation.context === 'private') {
      if (payload?.kind !== 'panel-private' || !payload.panelMessageId) return null;
      return panelAgg.messageById(this.bus.store, payload.panelMessageId)?.withdrawn ?? null;
    }
    if (payload?.message?.id) {
      return messagesAgg.byId(this.bus.store, payload.message.id)?.withdrawn ?? null;
    }
    return null;
  }
  beginStarting(conversationId) {
    if (!conversationId) return;
    this.startingConversations.set(conversationId, (this.startingConversations.get(conversationId) ?? 0) + 1);
  }
  endStarting(conversationId) {
    if (!conversationId) return;
    const count = this.startingConversations.get(conversationId) ?? 0;
    if (count <= 1) this.startingConversations.delete(conversationId);
    else this.startingConversations.set(conversationId, count - 1);
  }
  isStarting(conversationId) {
    return (this.startingConversations.get(conversationId) ?? 0) > 0;
  }
  notify(groupId, recipient, text) {
    if (this.bus.closing || !recipient || !this.bus.store.get('SELECT 1 FROM groups WHERE id=?', groupId)) return;
    const notice = messagesAgg.append(this.bus.store, groupId, 'system', recipient, 'system', text);
    this.bus.eventSink.emitNotice(notice);
  }
  /** 回合输入中的计划与预算:主控读自己的当前计划,普通成员只读自己的任务上限。 */
  roundTaskContext(groupId, ownerId) {
    const controller = this.bus.teamController(groupId);
    const revision = controller.assignment?.revision ?? 0;
    if (controller.id === ownerId) {
      const plan = this.bus.currentPlan(groupId);
      const pendingCancellations = this.bus.pendingCancellations(groupId);
      return {
        plan: {
          planId: plan?.planId ?? `plan-${revision}`,
          revision,
          limit: 20,
          steps: plan?.tasks ?? [],
        },
        ...(pendingCancellations.length ? { pendingCancellations } : {}),
      };
    }
    const row = this.bus.store.get('SELECT tasks FROM agent_tasks WHERE owner_id=? AND group_id=?', ownerId, groupId);
    return { taskBudget: { used: row ? JSON.parse(row.tasks).length : 0, limit: 20 } };
  }
  pump() {
    if (this.bus.closing) return;
    // 待定 workspace 切换优先结算:旧目录回合已停的团队在这里生效新目录并
    // 失效成员会话,之后的投递扫描自然按新目录开工;未结算前 canRun 继续拦截。
    const settledGroups = externalAgg.settlePendingWorkspaces(this.bus.store);
    for (const gid of settledGroups) {
      this.bus.toolApprovals?.clearSessionAllowlistForGroup(gid);
    }
    for (const entry of this.bus.store.pendingDeliveries()) {
      const conversation = conversationsAgg.byId(this.bus.store, entry.conversation_id);
      if (!conversation) continue;
      const isPrivate = conversation.owner_kind === 'panel_agent' && conversation.context === 'private';
      const canRun = isPrivate ? !this.bus.closing : (conversation.group_id ? this.bus.canRun(conversation.group_id) : true);
      const hasUnknown = isPrivate ? turnsAgg.hasUnknown(this.bus.store, conversation.id) : false;
      const withdrawn = this.resolveOutboxWithdrawn(conversation, entry);
      const decision = decideOutboxConsumption({
        accepted: entry.accepted,
        withdrawn,
        editHoldUntil: entry.edit_hold_until ?? null,
        isRunning: this.bus.running.has(conversation.id),
        isStarting: this.isStarting(conversation.id) || this.inFlightEntries.has(entry.id),
        hasUnknown,
        canRun,
      });
      if (decision.action === 'hold') {
        this.scheduleEditHoldWake(entry.id, entry.edit_hold_until);
        continue;
      }
      if (decision.action !== 'consume') continue;
      this.clearEditHoldTimer(entry.id);
      if (entry.owner_kind === 'panel_agent') {
        if (conversation.context === 'private') this.trackDelivery(entry, () => this.bus.deliverPanelPrivate(entry));
        else this.trackDelivery(entry, () => this.bus.deliverPanel(entry));
      }
      else this.trackDelivery(entry, () => this.bus.deliver(entry));
    }
    for (const message of messagesAgg.pending(this.bus.store)) {
      if (messagesAgg.isAttached(this.bus.store, message.id)) continue;
      if (!this.bus.canRun(message.group_id)) continue;
      const controller = this.bus.teamController(message.group_id);
      if (message.recipient === controller.id && controller.kind === 'panel_agent') {
        const session = conversationsAgg.forPanelAgent(this.bus.store, controller.id, 'coordination', { groupId: message.group_id });
        if (this.bus.running.has(session.id) || this.isStarting(session.id) || messagesAgg.hasPendingDelivery(this.bus.store, session.id)) continue;
        const entry = messagesAgg.prepareDelivery(this.bus.store, session, message);
        if (entry) this.trackDelivery(entry, () => this.bus.deliverPanel(entry));
        continue;
      }
      if (message.recipient === controller.id && controller.kind === 'external_agent') {
        this.bus.enqueueExternalMessage(controller.id, message);
        continue;
      }
      const endpoint = conversationsAgg.forMember(this.bus.store, message.recipient, message.recipient === controller.id ? 'coordination' : `pair:${message.sender}`, { peer: message.recipient === controller.id ? null : message.sender });
      if (this.bus.running.has(endpoint.id) || this.isStarting(endpoint.id) || messagesAgg.hasPendingDelivery(this.bus.store, endpoint.id)) continue;
      const entry = messagesAgg.prepareDelivery(this.bus.store, endpoint, message);
      if (entry) this.trackDelivery(entry, () => this.bus.deliver(entry));
    }
  }

  /**
   * 投递是异步的:调度循环不等待单次投递,但必须接住整条链上漏出的异常,
   * 否则服务重启/测试收尾关闭数据库后会出现未处理的 Promise 拒绝。
   */
  trackDelivery(entry, start) {
    this.inFlightEntries.add(entry.id);
    this.beginStarting(entry.conversation_id);
    let promise;
    try {
      promise = typeof start === 'function' ? start() : start;
    } catch (error) {
      this.inFlightEntries.delete(entry.id);
      this.endStarting(entry.conversation_id);
      try {
        messagesAgg.setDeliveryError(this.bus.store, entry, error.message);
        const conversation = conversationsAgg.byId(this.bus.store, entry.conversation_id);
        let msgId = entry.message_id ?? null;
        if (!msgId && entry.payload) { try { msgId = JSON.parse(entry.payload)?.message?.id ?? null; } catch { msgId = null; } }
        this.emitDeliveryFailure(conversation?.group_id ?? null, msgId, error.message);
      } catch {
        // 存储已关闭(进程退出或测试收尾):静默。
      }
      return;
    }
    if (!promise || typeof promise.then !== 'function') {
      this.inFlightEntries.delete(entry.id);
      this.endStarting(entry.conversation_id);
      return;
    }
    promise.catch(error => {
      try {
        messagesAgg.setDeliveryError(this.bus.store, entry, error.message);
        const conversation = conversationsAgg.byId(this.bus.store, entry.conversation_id);
        let msgId = entry.message_id ?? null;
        if (!msgId && entry.payload) { try { msgId = JSON.parse(entry.payload)?.message?.id ?? null; } catch { msgId = null; } }
        this.emitDeliveryFailure(conversation?.group_id ?? null, msgId, error.message);
      } catch {
        // 存储已关闭(进程退出或测试收尾):静默,避免二次未处理拒绝。
      }
    }).finally(() => {
      this.inFlightEntries.delete(entry.id);
      this.endStarting(entry.conversation_id);
    });
  }
  canRun(groupId) {
    return !this.bus.deletingGroups.has(groupId)
      && this.bus.collaboration.communicationOpen(groupId)
      && !this.bus.collaboration.unknown(groupId).length
      && !this.bus.panelUnknown(groupId).length
      && !teamsAgg.hasPendingWorkspace(this.bus.store, groupId);
  }
  async deliver(entry) {
    const endpoint = conversationsAgg.byId(this.bus.store, entry.conversation_id);
    if (!endpoint || endpoint.owner_kind !== 'member' || !this.bus.store.get('SELECT 1 FROM members WHERE id=? AND removed IS NULL', endpoint.member_id)) return;
    const input = JSON.parse(entry.payload);
    const group = this.bus.store.group(endpoint.group_id);
    const member = this.bus.store.member(endpoint.member_id);
    let payload = input;
    try {
      // 第二道关：拉起宿主前按最新模型选择、实时目录与最新有效策略重算能力要求。
      // 不满足的消息逐条保留为投递失败，绝不启动宿主；同批满足项继续正常投递。
      // 没有持久化要求时保持原同步投递路径，不额外等待也不能被探测阻塞。
      const deliveryMessages = [input.message, ...(input.additionalMessages ?? []), ...(input.notes ?? [])];
      const recheck = this.bus.capabilities.hasDeliveryRequirements(deliveryMessages)
        ? await this.bus.capabilities.recheckDelivery({ group, member, messages: deliveryMessages })
        : null;
      if (recheck?.blocked.length) {
        const allowedIds = new Set(recheck.allowed.map(item => item.message.id));
        const blockedIds = new Set(recheck.blocked.map(item => item.message.id));
        const sends = [input.message, ...(input.additionalMessages ?? [])];
        const allowedMessages = sends.filter(row => allowedIds.has(row.id));
        const blockedMessages = sends.filter(row => blockedIds.has(row.id));
        const allowedNotes = (input.notes ?? []).filter(row => allowedIds.has(row.id));
        const base = { groupId: input.groupId, conversation: input.conversation };
        const allowedPayload = allowedMessages.length
          ? {
              ...base,
              message: allowedMessages[0],
              ...(allowedMessages.length > 1 ? { additionalMessages: allowedMessages.slice(1) } : {}),
              notes: allowedNotes,
            }
          : null;
        const blockedPayload = {
          ...base,
          message: blockedMessages[0],
          ...(blockedMessages.length > 1 ? { additionalMessages: blockedMessages.slice(1) } : {}),
          notes: [],
        };
        messagesAgg.splitDelivery(this.bus.store, entry, {
          allowedPayload,
          blockedPayload,
          blockedMessageIds: blockedMessages.map(row => row.id),
          error: recheck.blocked.map(item =>
            `能力复核未通过：缺少 ${item.evaluation.missingCapabilities.join(', ')}（${item.evaluation.reasons.join('；')}）`).join('；'),
        });
        this.bus.capabilities.notifyBlocked({ group, member, blocked: recheck.blocked, recheck: true });
        for (const item of recheck.blocked) {
          this.emitDeliveryFailure(endpoint.group_id, item.message.id, item.evaluation.reasons.join('；'));
        }
        if (!allowedPayload) return;
        payload = allowedPayload;
      }
    } catch (error) {
      this.failDelivery(endpoint, input, entry, error);
      return;
    }
    this.bus.runEndpoint(endpoint, context => {
      if (context.schema !== CONTEXT_SCHEMA_VERSION) {
        return legacyGroupDeliveryPrompt(payload);
      }
      const currentGroup = this.bus.store.group(endpoint.group_id);
      const buildInput = teamCapabilities => JSON.stringify(this.bus.information.turnInput({
        group: currentGroup,
        charter: currentGroup.charter,
        policy: context.policy,
        input: payload,
        schema: context.schema,
        ...(teamCapabilities ? { teamCapabilities } : {}),
        ...this.roundTaskContext(currentGroup.id, endpoint.member_id),
      }));
      // 团队能力名片只进主控协调回合；普通 pair 会话保持同步构造的输入。
      if (endpoint.context !== 'coordination') return buildInput(null);
      return this.bus.capabilities.teamCapabilities(currentGroup).then(buildInput);
    }, () => {
      messagesAgg.markDeliveryAccepted(this.bus.store, entry);
      if (payload.message?.sender === 'user') {
        this.bus.eventSink.emitDirectiveUpdate({
          scope: 'team',
          groupId: endpoint.group_id,
          conversationId: endpoint.id,
          messageId: payload.message.id,
          action: 'accepted',
          directive: this.bus.teamDirectives.pending(endpoint.group_id),
        });
      }
    }, [payload.message, ...(payload.additionalMessages ?? []), ...(payload.notes ?? [])]).catch(error => {
      this.failDelivery(endpoint, payload, entry, error);
    }).catch(() => {});
  }
  failDelivery(endpoint, input, entry, error) {
    try {
      messagesAgg.setDeliveryError(this.bus.store, entry, error.message);
    } catch {
      // 存储已关闭(进程退出或测试收尾):没有可落账的投递记录,保持静默。
      return;
    }
    if (this.bus.closing) return;
    // 失败状态由气泡下方的回执标签承载（点开是完整原文）；不再往消息流写第二条通知,
    // 否则同一条消息有两处呈现,报错又被铺回聊天里。事件只给命令行观察,不落库。
    this.emitDeliveryFailure(endpoint.group_id, input.message.id, error.message, messagesAgg.deliveryAccepted(this.bus.store, entry));
  }
  emitDeliveryFailure(groupId, messageId, reason, accepted = null) {
    this.bus.eventSink.emitDeliveryFailure({ groupId, messageId, reason, accepted });
  }
  // Panel 主控协作会话投递:与成员投递同构(turnInput 构造、legacy 回落、accepted/error 写点)。
  async deliverPanel(entry) {
    const session = conversationsAgg.byId(this.bus.store, entry.conversation_id);
    if (!session || session.owner_kind !== 'panel_agent' || session.context !== 'coordination') return;
    const panelAgent = this.bus.store.get('SELECT * FROM panel_agents WHERE id=?', session.panel_agent_id);
    if (!panelAgent) return;
    const input = JSON.parse(entry.payload);
    const schema = this.bus.information.panelSchemaForStart(session);
    let prompt;
    try {
      if (schema === CONTEXT_SCHEMA_VERSION) {
        const group = this.bus.store.group(session.group_id);
        // 用户请求的未回执清单随回合输入注入:让主控凭可见状态行动,不凭跨回合记忆;
        // 回执发布后查询为空,注入自动消失。主控完成任务须先发布回执,未发布不得声称已发布。
        const awaitingReceipt = this.bus.store.all(
          `SELECT r.id AS requestId, r.operation_id AS operationId, r.created
           FROM team_requests r
           WHERE r.group_id=? AND r.controller_id=?
             AND NOT EXISTS (SELECT 1 FROM team_request_receipts x WHERE x.request_id=r.id)`,
          group.id,
          panelAgent.id,
        );
        // Panel 协调席同样拿到团队能力名片,便于派工前对照能力选择成员。
        const teamCapabilities = await this.bus.capabilities.teamCapabilities(group);
        prompt = JSON.stringify(this.bus.information.turnInput({
          group,
          charter: group.charter,
          policy: { mode: 'communication', allowShell: false, domain: 'communication' },
          input,
          schema,
          teamCapabilities,
          ...this.roundTaskContext(group.id, panelAgent.id),
          ...(awaitingReceipt.length ? { awaitingReceipt } : {}),
        }));
      } else {
        prompt = legacyPanelDeliveryPrompt(input);
      }
    } catch (error) {
      this.failPanelDelivery(session, input, entry, error);
      return;
    }
    this.bus.runPanelTurn({
      session: { ...session, group_id: session.group_id },
      panelAgent,
      prompt,
      activeTeamId: session.group_id,
      inputs: [input.message, ...(input.additionalMessages ?? []), ...input.notes],
      onAccepted: () => {
        messagesAgg.markDeliveryAccepted(this.bus.store, entry);
        if (input.message?.sender === 'user') {
          this.bus.eventSink.emitDirectiveUpdate({
            scope: 'team',
            groupId: session.group_id,
            conversationId: session.id,
            messageId: input.message.id,
            action: 'accepted',
            directive: this.bus.teamDirectives.pending(session.group_id),
          });
        }
      },
    }).catch(error => {
      this.failPanelDelivery(session, input, entry, error);
    });
  }
  failPanelDelivery(session, input, entry, error) {
    messagesAgg.setDeliveryError(this.bus.store, entry, error.message);
    // 与成员投递失败同口径:状态看回执标签,事件只给命令行,不写进消息流。
    this.bus.eventSink.emitDeliveryFailure({
      groupId: session.group_id,
      messageId: input.message.id,
      reason: error.message,
      accepted: messagesAgg.deliveryAccepted(this.bus.store, entry),
    });
  }
  // Panel 私聊待投递/纠偏/互动答复投递:消息已先行落库,这里负责准备附件并发起回合。
  deliverPanelPrivate(entry) {
    const session = conversationsAgg.byId(this.bus.store, entry.conversation_id);
    if (!session || session.owner_kind !== 'panel_agent' || session.context !== 'private') return;
    const panelAgent = this.bus.store.get('SELECT * FROM panel_agents WHERE id=?', session.panel_agent_id);
    if (!panelAgent) {
      messagesAgg.setDeliveryError(this.bus.store, entry, 'Panel Agent 不存在');
      return;
    }
    // 会话忙碌或存在待核实运行时挂起:条目保持 pending,回合收尾或用户核实后由 pump 续投。
    if (this.bus.running.has(session.id)) return;
    if (turnsAgg.hasUnknown(this.bus.store, session.id)) return;
    const payload = JSON.parse(entry.payload);
    const row = this.bus.store.get('SELECT * FROM panel_messages WHERE id=? AND panel_agent_id=?', payload.panelMessageId, panelAgent.id);
    if (!row || row.withdrawn) {
      if (!row) messagesAgg.setDeliveryError(this.bus.store, entry, '答复消息已被删除');
      return;
    }
    const attachmentIds = Array.isArray(payload.attachmentIds) && payload.attachmentIds.length
      ? payload.attachmentIds
      : this.bus.store.panelAttachments(row.id).map(item => item.id);
    const attachments = attachmentIds.length ? this.bus.attachmentPrepare(panelAgent.id, attachmentIds) : [];
    return this.bus.runPanelTurn({
      session,
      panelAgent,
      sourceUserMessageId: row.id,
      prompt: row.text,
      activeTeamId: null,
      attachments,
      onAccepted: () => {
        messagesAgg.markDeliveryAccepted(this.bus.store, entry);
        this.bus.eventSink.emitDirectiveUpdate({
          scope: 'panel-private',
          groupId: null,
          conversationId: session.id,
          messageId: row.id,
          action: 'accepted',
          directive: this.bus.panelPendingDirective(),
        });
      },
    }).catch(error => {
      this.failPanelPrivateDelivery(session, entry, error);
    });
  }
  failPanelPrivateDelivery(session, entry, error) {
    messagesAgg.setDeliveryError(this.bus.store, entry, error.message);
    if (this.bus.closing) return;
    this.bus.store.panelAppend(session.panel_agent_id, 'private', 'system',
      `一条互动答复投递失败：${error.message}。不会自动重试。`);
  }
  async runEndpoint(endpoint, text, onAccepted = () => {}, inputs = []) {
    this.bus.collaboration.requireCommunication(endpoint.group_id);
    if (this.bus.running.has(endpoint.id)) throw new Error('该会话正在运行');
    this.beginStarting(endpoint.id);
    try {
    const member = this.bus.store.member(endpoint.member_id);
    const group = this.bus.store.group(member.group_id);
    const host = this.bus.hosts.get(member.host);
    if (!host) throw new Error(`宿主未配置: ${member.host}`);
    const requestedPolicy = this.bus.collaboration.policy(endpoint);
    // 执行前按最新成员策略上限 × 群策略 × 宿主执行能力重算，禁止用 Group 字段覆盖成员级收敛值。
    // 协调边界与未声明执行能力的宿主走同步分支，保持原有回合启动时序（不额外插入 tick）。
    const executionPolicy = this.bus.capabilities.runPolicy(group, member, requestedPolicy)
      ?? await this.bus.capabilities.executionPolicyFor(group, member, { persist: false });
    const effectiveMode = executionPolicy.effective;
    const shellCapable = Array.isArray(executionPolicy.capabilities) && executionPolicy.capabilities.includes('exec.shell');
    const allowShell = effectiveMode === 'communication'
      ? false
      : (shellCapable && executionPolicy.allowShell === true);
    const allowBrowser = effectiveMode === 'communication' ? false : executionPolicy.allowBrowser === true;
    const effectiveApproval = effectiveApprovalMode({
      groupMode: group.approval_mode ?? 'auto',
      memberMode: member.approval_mode ?? null,
      approvalSupported: host.approvalSupported === true,
    });
    // 执行能力随策略进入回合上下文：宿主执行、附件边界与失败归因共用同一份裁剪结果。
    const policy = {
      ...requestedPolicy,
      mode: effectiveMode,
      allowShell,
      allowBrowser,
      requestedMode: requestedPolicy.mode,
      capabilities: effectiveMode === 'communication' ? [] : [...(executionPolicy.capabilities ?? [])],
      toolBrowser: effectiveMode === 'communication' ? false : executionPolicy.toolBrowser === true,
      browserReason: effectiveMode === 'communication'
        ? 'communication 策略下浏览器/Computer Use 工具一律禁用'
        : executionPolicy.browserReason ?? null,
      approvalMode: effectiveMode === 'communication' ? 'auto' : effectiveApproval.effective,
    };
    this.bus.requirePolicy(member, policy);
    const sessionKey = typeof host.sessionKey === 'function' ? host.sessionKey({ policy, endpoint, member }) : 'default';
    if (typeof sessionKey !== 'string' || !sessionKey.trim()) throw new Error('宿主会话域无效');
    const fallbackSession = sessionKey === 'default' ? endpoint.session : null;
    const { binding, previousPolicy } = conversationsAgg.sessionState(this.bus.store, endpoint.id, sessionKey, { fallbackSession });
    const effectiveEndpoint = { ...endpoint, session: binding?.session ?? fallbackSession };
    const schema = this.bus.information.memberSchemaForSession(endpoint, sessionKey, binding?.session ?? fallbackSession);
    // 回调可以是同步字符串或异步快照:同步返回值不引入额外 tick,保持原有回合启动时序。
    let prompt = typeof text === 'function'
      ? text({ schema, policy, sessionKey, group, endpoint: effectiveEndpoint })
      : text;
    if (prompt && typeof prompt.then === 'function') prompt = await prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('回合输入为空');
    const instructions = this.bus.rules(endpoint, schema);
    this.bus.information.assertRuleBudget(instructions, schema);
    const pairPeerId = endpoint.context.startsWith('pair:') ? endpoint.context.slice(5) : null;
    const pairPeerName = pairPeerId
      ? (pairPeerId === 'user' ? '用户' : this.bus.store.get('SELECT name FROM members WHERE id=?', pairPeerId)?.name ?? pairPeerId)
      : null;
    const streamScope = {
      groupId: group.id,
      endpointId: endpoint.id,
      memberId: member.id,
      memberName: member.name,
      host: member.host,
      context: endpoint.context,
    };
    let executionWorkspace = group.workspace;
    // 成员启用 git worktree 隔离且允许项目操作时，回合强制在成员 worktree 内运行；目录失效绝不回退主工作区。
    if (member.workspace_mode === 'worktree' && policy.mode !== 'communication') {
      assertWorktreeUsable(member.worktree_path);
      executionWorkspace = member.worktree_path;
    }
    const trackWorktreeCheckpoints = member.workspace_mode === 'worktree' && policy.mode === 'workspace-write';
    if (trackWorktreeCheckpoints) {
      try {
        this.bus.lifecycle.captureWorktreeCheckpointForMember(group.id, member.id, {
          kind: 'pre_turn',
          summary: '回合前基线',
        });
      } catch { /* 基线捕获失败不阻断正常回合执行 */ }
    }
    const pendingRollbackNotice = policy.mode !== 'communication' && typeof member.pending_rollback_notice === 'string' && member.pending_rollback_notice.trim()
      ? member.pending_rollback_notice.trim()
      : null;
    if (pendingRollbackNotice) {
      prompt = `[系统通知 · Worktree 代码已回滚]\n${pendingRollbackNotice}\n\n${prompt}`;
    }
    let startedTurnId = null;
    return this.bus.turnExecutor.run({
      conversation: endpoint,
      actor: member,
      host,
      executorKind: 'member',
      executorId: endpoint.member_id,
      inputs,
      prompt,
      instructions,
      schema,
      policy,
      previousPolicy: previousPolicy ? { signature: previousPolicy } : null,
      workspace: executionWorkspace,
      tools: toolsFor(member.role, endpoint.context),
      hostEndpoint: effectiveEndpoint,
      liveEndpoint: effectiveEndpoint,
      sessionKey,
      phaseGroupId: group.id,
      emit: (turnId, event) => this.bus.events.member(endpoint.id, event, turnId),
      executeTool: (turnId, name, args, metadata) => this.bus.tool(endpoint.id, endpoint.key, name, args, { ...metadata, turnId }),
      accepted: () => {
        if (pendingRollbackNotice) {
          try { teamsAgg.clearMemberPendingRollbackNotice(this.bus.store, member.id); } catch { /* 忽略清理异常 */ }
        }
        onAccepted();
      },
      onSession: (turnId, session) => {
        conversationsAgg.saveBinding(this.bus.store, endpoint.id, sessionKey, session);
        conversationsAgg.setSession(this.bus.store, endpoint.id, session);
        endpoint.session = session;
        effectiveEndpoint.session = session;
        turnsAgg.setSession(this.bus.store, turnId, session);
      },
      onPolicy: (turnId, signature) => conversationsAgg.setPolicySignature(this.bus.store, endpoint.id, signature, sessionKey),
      onStart: turnId => {
        startedTurnId = turnId;
        return this.bus.events.member(endpoint.id, {
          type: 'framework.session_scope',
          domain: policy.domain,
          sessionKey,
          session: binding?.session ?? fallbackSession,
          reused: Boolean(binding?.session ?? fallbackSession),
          contextSchemaVersion: schema,
        }, turnId);
      },
      rememberSchema: turnId => this.bus.information.rememberTurnSchema(turnId, 'member', schema, sessionKey),
      createToolStream: turnId => {
        const scope = { ...streamScope, turnId };
        const run = this.bus.createToolStreamRun(scope);
        return payload => this.bus.observeToolStreamDelta(scope, run.streams, payload);
      },
      streamFactories: turnId => ({
        panel: null,
        team: (endpoint.context === 'coordination' && inputs.some(message => message.sender === 'user')) || pairPeerId
          ? {
              id: turnId,
              groupId: group.id,
              endpointId: endpoint.id,
              memberId: member.id,
              memberName: member.name,
              recipientName: pairPeerId ? pairPeerName : '用户',
              pairKey: pairPeerId ? [member.id, pairPeerId].sort().join(':') : '',
              kind: 'reply',
              host: member.host,
              context: endpoint.context,
              turnId,
              text: '',
              reasoning: '',
              runPhase: 'accepted',
              tool: null,
              created: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }
          : null,
      }),
      measure: { groupId: group.id, fixed: schema === CONTEXT_SCHEMA_VERSION },
      telemetry: { groupId: group.id, sessionKey, host: member.host, context: endpoint.context, turnKind: 'member' },
      getHostSessionId: () => effectiveEndpoint.session ?? null,
      onComplete: (turnId, result, abort) => {
        const publishedReplies = !abort.signal.aborted && endpoint.context === 'coordination'
          ? this.bus.teamDirectives.publishOutput(turnId, result)
          : [];
        return publishedReplies?.[0] ?? null;
      },
      nativeTurnEvent: false,
      failureDetail: true,
      onFinally: () => {
        if (trackWorktreeCheckpoints && !this.bus.closing && !this.bus.deletingGroups.has(group.id)) {
          try {
            this.bus.lifecycle.captureWorktreeCheckpointForMember(group.id, member.id, {
              kind: 'post_turn',
              turnId: startedTurnId,
              summary: '回合后存档点',
            });
          } catch { /* 回合收尾存档失败不影响主调度 */ }
        }
        setImmediate(() => this.bus.pump());
      },
    });
    } finally {
      this.endStarting(endpoint.id);
    }
  }

  async privateTurn(groupId, text) {
    this.bus.store.group(groupId);
    const controller = this.bus.teamController(groupId);
    if (controller.kind === 'panel_agent') return this.bus.teamDirectives.submit(groupId, { text, controllerId: controller.id, operationId: randomUUID() });
    return this.bus.runEndpoint(conversationsAgg.forMember(this.bus.store, controller.id, 'private'), text);
  }
  async stopWhere(predicate, { graceMs } = {}) {
    const active = [...this.bus.running.values()].filter(({ endpoint }) => predicate(endpoint));
    if (!active.length) return 0;
    for (const item of active) {
      this.bus.toolApprovals.cancelForTurn(item.turnId, '回合已停止或被打断');
      item.abort.abort();
    }
    const effectiveGraceMs = graceMs ?? this.bus.gracefulStopTimeoutMs ?? GRACEFUL_STOP_TIMEOUT_MS;
    const pending = new Set(active);
    for (const item of active) {
      Promise.resolve(item.done).catch(() => {}).finally(() => pending.delete(item));
    }
    const startedAt = Date.now();
    let timedOut = false;
    let graceTimer = null;
    try {
      await Promise.race([
        Promise.allSettled(active.map(item => item.done)),
        new Promise(resolve => {
          graceTimer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, effectiveGraceMs);
          graceTimer.unref?.();
        }),
      ]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
    if (pending.size > 0) {
      const elapsedMs = timedOut ? Math.max(effectiveGraceMs, Date.now() - startedAt) : Date.now() - startedAt;
      const toForce = [...pending];
      await Promise.allSettled(toForce.map(async item => {
        const decision = decideStopEscalation({ elapsedMs, graceMs: effectiveGraceMs, exited: false });
        if (decision.action === 'force_kill' && typeof item.host?.forceStop === 'function') {
          await item.host.forceStop({
            turnId: item.turnId,
            conversationId: item.endpoint.id,
            endpoint: item.endpoint,
          });
        }
      }));
      await Promise.allSettled(toForce.map(item => item.done));
    }
    return active.length;
  }
  async interruptConversationAndPump(conversationId) {
    await this.stopWhere(endpoint => endpoint.id === conversationId);
    if (!this.bus.closing) this.pump();
  }
  retry(groupId) { this.bus.collaboration.requireCommunication(groupId); messagesAgg.resetDeliveryErrorsForGroup(this.bus.store, groupId); this.bus.pump(); return { retryRequested: true }; }
  resetSession(endpointId, reason, sessionKey = null) {
    const e = conversationsAgg.byId(this.bus.store, endpointId);
    if (!e || e.owner_kind !== 'member' || this.bus.running.has(e.id) || this.bus.collaboration.unknown(e.group_id).some(r => r.endpoint_id === e.id)) throw new Error('会话不存在、运行中或停止状态未核实');
    if (typeof reason !== 'string' || !reason.trim()) throw new Error('需要明确重建会话的原因');
    this.bus.events.member(e.id, { type: 'framework.session_rotated', previousSession: e.session, reason });
    const rotationKeys = sessionKey
      ? [sessionKey]
      : [...new Set([...conversationsAgg.sessionKeysForRotation(this.bus.store, e.id), 'default'])];
    for (const key of rotationKeys) this.bus.telemetry.rotateSession(e.id, key);
    // v7 起绑定/策略/格式同表;resetSession 本就三者同步删除,整行删除语义一致。
    const remainingSession = conversationsAgg.resetBindings(this.bus.store, e.id, sessionKey);
    conversationsAgg.setSession(this.bus.store, e.id, remainingSession);
    this.bus.toolApprovals.clearSessionAllowlist(e.id);
    return { endpointId: e.id, previousSession: e.session, sessionKey, historyRetained: true };
  }
}
