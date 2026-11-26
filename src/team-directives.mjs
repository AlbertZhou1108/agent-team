// User-facing directive receipts share the existing trusted-user dispatch path.
// operation_records(scope='team-directive') 记录 指令编号 -> 触发消息 的幂等链接。
import {
  decideSendAction,
  decidePendingMutation,
  computeEditHoldUntil,
  isEditHoldActive,
} from './core/dispatch-decisions.mjs';
import * as messagesAgg from './aggregates/messages.mjs';
import * as turnsAgg from './aggregates/turns.mjs';
import * as conversationsAgg from './aggregates/conversations.mjs';
import * as settingsAgg from './aggregates/settings.mjs';

export class TeamDirectives {
  constructor(bus) {
    this.bus = bus;
  }
  coordinationConversation(groupId) {
    const controller = this.bus.teamController(groupId);
    if (controller.kind === 'external_agent') return { controller, conversation: null };
    const conversation = controller.kind === 'panel_agent'
      ? conversationsAgg.forPanelAgent(this.bus.store, controller.id, 'coordination', { groupId })
      : conversationsAgg.forMember(this.bus.store, controller.id, 'coordination');
    return { controller, conversation };
  }
  formatPendingDirective(groupId, conversationId, row) {
    if (!row) return null;
    const editHoldUntil = row.outbox.edit_hold_until ?? null;
    return {
      scope: 'team',
      groupId,
      conversationId,
      outboxId: row.outbox.id,
      messageId: row.message.id,
      seq: row.message.seq,
      text: row.message.text,
      created: row.message.created,
      editHoldUntil,
      isEditing: isEditHoldActive(editHoldUntil),
      error: row.outbox.error ?? null,
    };
  }
  pending(groupId) {
    this.bus.store.group(groupId);
    const { conversation } = this.coordinationConversation(groupId);
    if (!conversation) return null;
    const row = messagesAgg.pendingUserDirectiveForConversation(this.bus.store, conversation.id);
    return this.formatPendingDirective(groupId, conversation.id, row);
  }
  assertMutablePending(groupId, messageId = null) {
    this.bus.collaboration.requireCommunication(groupId);
    const { controller, conversation } = this.coordinationConversation(groupId);
    if (!conversation) {
      throw Object.assign(new Error('外部主控不使用本地指令排队'), { status: 400 });
    }
    const row = messagesAgg.pendingUserDirectiveForConversation(this.bus.store, conversation.id);
    if (!row) {
      if (messageId) {
        const message = messagesAgg.byIdInGroup(this.bus.store, messageId, groupId);
        const entry = message ? messagesAgg.deliveryStateForMessage(this.bus.store, messageId) : null;
        const verdict = decidePendingMutation({
          accepted: entry?.accepted ?? (message ? 'accepted' : null),
          withdrawn: message?.withdrawn ?? null,
          operation: 'mutate',
        });
        if (!verdict.allowed) throw Object.assign(new Error(verdict.reason), { status: verdict.status, code: verdict.code });
      }
      throw Object.assign(new Error('当前没有待投递指令'), { status: 404, code: 'NO_PENDING_DIRECTIVE' });
    }
    if (messageId && row.message.id !== messageId) {
      const targetMessage = messagesAgg.byIdInGroup(this.bus.store, messageId, groupId);
      const entry = targetMessage ? messagesAgg.deliveryStateForMessage(this.bus.store, messageId) : null;
      const verdict = decidePendingMutation({
        accepted: entry?.accepted ?? (targetMessage ? 'accepted' : null),
        withdrawn: targetMessage?.withdrawn ?? null,
        operation: 'mutate',
      });
      if (!verdict.allowed) throw Object.assign(new Error(verdict.reason), { status: verdict.status, code: verdict.code });
      throw Object.assign(new Error('目标指令已不在待投递队列中'), { status: 409, code: 'ALREADY_ACCEPTED' });
    }
    const inFlight = this.bus.dispatch.inFlightEntries.has(row.outbox.id);
    const verdict = decidePendingMutation({
      accepted: inFlight ? 'in_flight' : row.outbox.accepted,
      withdrawn: row.message.withdrawn,
      operation: 'mutate',
    });
    if (!verdict.allowed) {
      throw Object.assign(new Error(verdict.reason), { status: verdict.status, code: verdict.code });
    }
    return { controller, conversation, row };
  }
  holdPending(groupId, body = {}) {
    const messageId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : null;
    const { conversation, row } = this.assertMutablePending(groupId, messageId);
    const editHoldUntil = computeEditHoldUntil();
    messagesAgg.setOutboxEditHold(this.bus.store, row.outbox.id, editHoldUntil);
    const pending = this.pending(groupId);
    this.bus.eventSink.emitDirectiveUpdate({
      scope: 'team',
      groupId,
      conversationId: conversation.id,
      messageId: row.message.id,
      action: 'held',
      directive: pending,
    });
    return { pending };
  }
  releasePendingHold(groupId, body = {}) {
    const messageId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : null;
    const { conversation, row } = this.assertMutablePending(groupId, messageId);
    messagesAgg.setOutboxEditHold(this.bus.store, row.outbox.id, null);
    this.bus.dispatch.clearEditHoldTimer(row.outbox.id);
    const pending = this.pending(groupId);
    this.bus.eventSink.emitDirectiveUpdate({
      scope: 'team',
      groupId,
      conversationId: conversation.id,
      messageId: row.message.id,
      action: 'unheld',
      directive: pending,
    });
    this.bus.pump();
    return { pending };
  }
  editPending(groupId, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['text', 'messageId'].includes(k))) {
      throw Object.assign(new Error('编辑指令参数无效'), { status: 400 });
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 48000) throw Object.assign(new Error('消息须为 1–48000 字符'), { status: 400 });
    const messageId = typeof body.messageId === 'string' && body.messageId ? body.messageId : null;
    const { conversation, row } = this.assertMutablePending(groupId, messageId);
    const updatedMessage = messagesAgg.updatePendingUserDirective(this.bus.store, {
      outboxId: row.outbox.id,
      messageId: row.message.id,
      text,
    });
    if (!updatedMessage) {
      throw Object.assign(new Error('指令已被接收执行，无法编辑或撤回'), { status: 409, code: 'ALREADY_ACCEPTED' });
    }
    this.bus.dispatch.clearEditHoldTimer(row.outbox.id);
    const pending = this.pending(groupId);
    this.bus.eventSink.emitDirectiveUpdate({
      scope: 'team',
      groupId,
      conversationId: conversation.id,
      messageId: updatedMessage.id,
      action: 'edited',
      directive: pending,
      message: updatedMessage,
    });
    this.bus.pump();
    return { pending, message: updatedMessage };
  }
  withdrawPending(groupId, body = {}) {
    const messageId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : null;
    const { controller, conversation, row } = this.assertMutablePending(groupId, messageId);
    const withdrawn = messagesAgg.withdrawPendingUserDirective(this.bus.store, {
      outboxId: row.outbox.id,
      messageId: row.message.id,
    });
    if (!withdrawn) {
      throw Object.assign(new Error('指令已被接收执行，无法编辑或撤回'), { status: 409, code: 'ALREADY_ACCEPTED' });
    }
    this.bus.dispatch.clearEditHoldTimer(row.outbox.id);
    const auditEvent = { type: 'framework.directive_withdrawn', messageId: row.message.id, seq: row.message.seq };
    if (controller.kind === 'panel_agent') this.bus.eventSink.recordPanelEvent(conversation.id, auditEvent);
    else this.bus.eventSink.recordMemberEvent(conversation.id, auditEvent);
    this.bus.eventSink.emitDirectiveUpdate({
      scope: 'team',
      groupId,
      conversationId: conversation.id,
      messageId: row.message.id,
      action: 'withdrawn',
      directive: null,
    });
    return { withdrawn: true, messageId: row.message.id };
  }
  async interruptPending(groupId, body = {}) {
    const messageId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : null;
    const { conversation, row } = this.assertMutablePending(groupId, messageId);
    messagesAgg.setOutboxEditHold(this.bus.store, row.outbox.id, null);
    this.bus.dispatch.clearEditHoldTimer(row.outbox.id);
    this.bus.eventSink.emitDirectiveUpdate({
      scope: 'team',
      groupId,
      conversationId: conversation.id,
      messageId: row.message.id,
      action: 'interrupting',
      directive: this.pending(groupId),
    });
    const stopped = await this.bus.stopWhere(endpoint => endpoint.id === conversation.id);
    this.bus.pump();
    return { interrupted: true, messageId: row.message.id, stopped };
  }
  publishOutput(turnId, text) {
    if (typeof text !== 'string' || !text.trim()) return;
    const s = this.bus.store;
    const replies = s.transaction(() => {
      const messages = messagesAgg.directiveInputMessages(s, turnId);
      const published = [];
      for (const input of messages) {
        // Only a response to this user or the same final text counts as a duplicate.
        // Messages sent to coworkers do not replace the user's answer.
        const existing = messagesAgg.publishedDirectiveReply(s, {
          groupId: input.group_id,
          sender: input.recipient,
          replyTo: input.id,
          turnId,
          text,
        });
        if (existing) continue;
        const reply = messagesAgg.append(s, input.group_id, input.recipient, 'user', 'send', text, input.id);
        messagesAgg.insertOrigin(s, { messageId: reply.id, turnId, callId: 'framework.final_output' });
        published.push(reply);
      }
      return published;
    });
    for (const reply of replies) this.bus.eventSink.emitMessage(reply);
    return replies;
  }
  recoverOutputs() {
    const s = this.bus.store;
    // Recover persisted outputs after a restart, including outputs created before
    // user-facing replies were supported. Never invoke the model again.
    const rows = turnsAgg.completedDirectiveOutputs(s);
    for (const row of rows) this.publishOutput(row.turn_id, JSON.parse(row.event).text);
  }
  submit(groupId, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(k => !['text', 'operationId', 'controllerId', 'mode'].includes(k))) throw new Error('指令参数无效');
    const { operationId, controllerId } = body;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 48000) throw new Error('消息须为 1–48000 字符');
    if (typeof operationId !== 'string' || !/^[\w-]{1,128}$/.test(operationId)) throw new Error('请求编号无效');
    if (typeof controllerId !== 'string' || !controllerId) throw new Error('缺少主 Agent 身份');
    const overrideMode = body.mode === undefined ? null : body.mode;
    let postCommit = null;
    const write = () => {
      this.bus.store.group(groupId);
      const previous = messagesAgg.directiveMessageByOperation(this.bus.store, { groupId, operationId });
      if (previous) {
        if (previous.text !== text || previous.recipient !== controllerId) throw new Error('请求编号已用于不同内容或主 Agent');
        return this.receipt(groupId, previous.id, operationId);
      }
      const controller = this.bus.teamController(groupId);
      if (controller.id !== controllerId) throw new Error('主 Agent 已变更，请刷新团队后重新发送');
      if (controller.kind === 'external_agent') {
        const { messageId } = this.bus.directive(groupId, text);
        this.bus.store.run("INSERT INTO operation_records(scope,scope_id,client_key,payload,ref,created) VALUES('team-directive',?,?,NULL,?,?)", groupId, operationId, messageId, new Date().toISOString());
        return this.receipt(groupId, messageId, operationId);
      }
      this.bus.collaboration.requireCommunication(groupId);
      const conversation = controller.kind === 'panel_agent'
        ? conversationsAgg.forPanelAgent(this.bus.store, controller.id, 'coordination', { groupId })
        : conversationsAgg.forMember(this.bus.store, controller.id, 'coordination');
      const existingPending = messagesAgg.pendingUserDirectiveForConversation(this.bus.store, conversation.id);
      const isRunning = this.bus.running.has(conversation.id) || this.bus.dispatch.isStarting(conversation.id);
      const defaultSendMode = settingsAgg.dispatchSettings(this.bus.store).defaultSendMode;
      const decision = decideSendAction({
        isRunning,
        hasPendingDirective: Boolean(existingPending),
        defaultSendMode,
        overrideMode,
      });
      if (decision.action === 'reject') {
        throw Object.assign(new Error(decision.reason), { status: decision.status, code: decision.code });
      }
      const message = messagesAgg.append(this.bus.store, groupId, 'user', controller.id, 'send', text);
      this.bus.store.run("INSERT INTO operation_records(scope,scope_id,client_key,payload,ref,created) VALUES('team-directive',?,?,NULL,?,?)", groupId, operationId, message.id, new Date().toISOString());
      messagesAgg.prepareDelivery(this.bus.store, conversation, message, () => false);
      postCommit = () => {
        const pending = this.pending(groupId);
        this.bus.eventSink.emitDirectiveUpdate({
          scope: 'team',
          groupId,
          conversationId: conversation.id,
          messageId: message.id,
          action: decision.action === 'interrupt_and_dispatch' ? 'interrupting' : 'enqueued',
          directive: pending,
        });
        if (decision.action === 'interrupt_and_dispatch') {
          queueMicrotask(() => void this.bus.dispatch.interruptConversationAndPump(conversation.id));
        } else {
          queueMicrotask(() => this.bus.pump());
        }
      };
      return this.receipt(groupId, message.id, operationId);
    };
    const result = this.bus.store.transaction(write);
    postCommit?.();
    return result;
  }
  receipt(groupId, messageId, operationId) {
    const s = this.bus.store;
    const message = messagesAgg.byIdInGroup(s, messageId, groupId);
    const entry = messagesAgg.deliveryStateForMessage(s, messageId);
    const unknown = turnsAgg.unknownTurnForMessage(s, messageId);
    // Acceptance means the host received the input, never that the work succeeded.
    return { operationId, messageId, seq: message.seq, recipient: message.recipient, created: message.created,
      status: entry?.accepted ? 'delivered' : unknown ? 'unknown' : entry?.error ? 'failed' : 'queued',
      error: entry?.error ?? null };
  }
  list(groupId) {
    this.bus.store.group(groupId);
    return messagesAgg.directiveOperations(this.bus.store, groupId)
      .map(r => this.receipt(groupId, r.id, r.operation_id));
  }
}
