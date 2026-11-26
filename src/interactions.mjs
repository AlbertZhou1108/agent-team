import { randomUUID } from 'node:crypto';
import * as messagesAgg from './aggregates/messages.mjs';

// 互动卡:成员与 Panel 发起的问答、控制动作的决策、答复投递与请求卡创建。
// 本模块不反向依赖 Bus;跨职责调用一律经由传入的 bus 引用。

const actionInteractionKinds = new Set(['takeover', 'handback', 'group_create', 'group_add', 'group_delete', 'member_model', 'member_policy']);

/** 卡片问题预览:答复文本里的引用前缀,按 code point 截断避免切坏表情。
 *  @param {unknown} text */
function questionPreview(text) {
  const points = Array.from(typeof text === 'string' ? text : '');
  return points.length > 120 ? `${points.slice(0, 120).join('')}…` : points.join('');
}

/** 多步提问的当前步:第一个尚未答复的步骤;全部答完返回 -1。
 *  @param {Array<Record<string, any>>} steps */
function flowStepIndex(steps) {
  return steps.findIndex(step => !step?.answer);
}

/** 校验单步答复并归一化;choice/input 的约束与单问卡一致。
 *  @param {Record<string, any>} step @param {Record<string, any> | null | undefined} answer */
function flowStepAnswer(step, answer) {
  if (step.kind === 'choice') {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.selected !== 'string' || !step.options?.includes(answer.selected)) {
      throw new Error('答复必须是 options 中的一个选项');
    }
    return { selected: answer.selected };
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.value !== 'string' || !answer.value.trim() || answer.value.length > 48000) {
    throw new Error('答复必须包含 1-48000 字符的文本');
  }
  return { value: answer.value };
}

/** 多步答复合成一条用户消息,逐步列出问题与答复,让发起者一次读全。
 *  @param {Record<string, any>} payload @param {Array<Record<string, any>>} steps */
function flowAnswerText(payload, steps) {
  const lines = steps.map((step, index) => {
    const answer = step.answer ?? {};
    const value = 'selected' in answer ? `用户选择:${answer.selected}` : `用户填写:\n${answer.value}`;
    return `${index + 1}. ${step.text} ${value}`;
  });
  return `「${questionPreview(payload.text)}」用户多步答复:\n${lines.join('\n')}`;
}

/** 动作请求的「同一决策」判据:只有同主体的新请求才替换旧 pending 卡,不同主体是独立决策、互不挤占。
 *  member_model/group_add/group_create 的主体记录在 args 里;takeover/handback/group_delete 每群只有一个决策槽。
 *  @param {string} kind @param {Record<string, any> | null | undefined} args */
export function actionSubjectKey(kind, args = {}) {
  if (kind === 'member_model' || kind === 'member_policy') return args?.member ?? '';
  if (kind === 'group_add' || kind === 'group_create') return args?.name ?? '';
  return '';
}

/** @param {Record<string, any> | null | undefined} row
 * @returns {Record<string, any> | null | undefined} */
export function interactionView(row) {
  if (!row) return row;
  return {
    ...row,
    // 卡片锚点消息:成员/协作互动为群消息,Panel 私聊互动为 panel_messages 行。
    message_id: row.message_id ?? row.panel_message_id ?? null,
    payload: JSON.parse(row.payload),
    ...(row.answer ? { answer: JSON.parse(row.answer) } : {}),
  };
}

/** @param {import("./types.mjs").BusRef} bus */
export class Interactions {
  constructor(/** @type {import("./types.mjs").BusRef} */ bus) {
    this.bus = bus;
  }
  /** @param {string} id @param {Record<string, any> | null | undefined} answer */
  decideInteraction(id, answer) {
    const row = this.bus.store.interaction(id);
    if (!row) throw new Error('互动不存在');
    if (row.state !== 'pending') throw new Error('互动已经结束');
    const payload = JSON.parse(row.payload);
    if (actionInteractionKinds.has(row.kind)) return this.bus.decideActionInteraction(row, payload, answer);
    if (row.kind === 'flow') return this.decideFlowInteraction(row, payload, answer);
    let text;
    if (row.kind === 'choice') {
      if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.selected !== 'string' || !payload.options?.includes(answer.selected)) {
        throw new Error('答复必须是 options 中的一个选项');
      }
      text = `「${questionPreview(payload.text)}」用户选择:${answer.selected}`;
    } else if (row.kind === 'input') {
      if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.value !== 'string' || !answer.value.trim() || answer.value.length > 48000) {
        throw new Error('答复必须包含 1-48000 字符的文本');
      }
      text = `「${questionPreview(payload.text)}」用户填写:\n${answer.value}`;
    } else throw new Error(`未知互动类型: ${row.kind}`);
    return this.deliverAnswer(row, text, answer);
  }
  /** 多步提问:卡片在本地逐题收集,一次提交全部答复;校验通过才落库并投递(发起者只被唤醒一次)。
   *  @param {Record<string, any>} row @param {Record<string, any>} payload @param {Record<string, any> | null | undefined} answer */
  decideFlowInteraction(row, payload, answer) {
    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    if (flowStepIndex(steps) < 0) throw new Error('互动已经结束');
    const answers = Array.isArray(answer?.answers) ? answer.answers : null;
    if (!answers) throw new Error(`多步提问需要一次提交 ${steps.length} 个答复`);
    if (answers.length !== steps.length) throw new Error(`需要同时回答 ${steps.length} 个问题`);
    // 先整体校验再落库:任一步不合法都保持 pending,不会出现半套答复。
    const resolved = steps.map((step, index) => ({ ...step, answer: flowStepAnswer(step, answers[index]) }));
    this.bus.store.updateInteractionPayload(row.id, { ...payload, steps: resolved });
    return this.deliverAnswer(row, flowAnswerText(payload, resolved), { answers: resolved.map(step => step.answer) });
  }
  /** @param {Record<string, any> | null | undefined} row @param {'added' | 'resolved' | 'cancelled'} action */
  emitQueueChange(row, action) {
    if (!row) return;
    this.bus.eventSink?.emitPendingQueueUpdate({
      scope: row.group_id ? 'team' : 'panel-private',
      groupId: row.group_id ?? null,
      conversationId: row.conversation_id ?? null,
      action,
      id: row.id,
      state: row.state,
      queueKind: 'interaction',
    });
  }
  /** 答复落库 + 投递:协作上下文进群记录并经 pump 唤醒,私人上下文经 outbox 投递。
   *  @param {Record<string, any>} row @param {string} text @param {Record<string, any>} answer */
  deliverAnswer(row, text, answer) {
    if (row.panel_agent_id) {
      if (row.message_id) {
        // 协作上下文发起:答复进群记录,经 pump 唤醒 Panel 主控 coordination 会话。
        const message = this.bus.store.transaction(() => {
          const value = messagesAgg.append(this.bus.store, row.group_id, 'user', row.panel_agent_id, 'send', text, row.message_id);
          this.bus.store.setInteractionState(row.id, 'answered', answer, value.id);
          return value;
        });
        this.bus.emit('message', message);
        queueMicrotask(() => this.bus.pump());
      } else {
        // 私人上下文发起:答复持久入队,经 outbox 投递唤醒 Panel 私人会话。
        this.bus.store.setInteractionState(row.id, 'answered', answer);
        this.bus.enqueuePanelPrivateAnswer(row.panel_agent_id, text);
      }
      const updated = interactionView(this.bus.store.interaction(row.id));
      this.emitQueueChange(updated, 'resolved');
      return updated;
    }
    const message = this.bus.store.transaction(() => {
      const value = messagesAgg.append(this.bus.store, row.group_id, 'user', row.member_id, 'send', text, row.message_id);
      this.bus.store.setInteractionState(row.id, 'answered', answer, value.id);
      return value;
    });
    this.bus.emit('message', message);
    queueMicrotask(() => this.bus.pump());
    const updated = interactionView(this.bus.store.interaction(row.id));
    this.emitQueueChange(updated, 'resolved');
    return updated;
  }
  /** @param {Record<string, any>} row @param {Record<string, any>} payload @param {Record<string, any> | null | undefined} answer */
  decideActionInteraction(row, payload, answer) {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || typeof answer.approved !== 'boolean') {
      throw new Error('答复必须包含 approved 布尔值');
    }
    const executors = /** @type {Record<string, () => unknown>} */ ({
      takeover: () => this.bus.takeoverTeam(payload.groupId, payload.baseRevision),
      handback: () => this.bus.handbackTeam(payload.groupId, payload.baseRevision),
      group_create: () => this.bus.createGroup(payload.args),
      group_add: () => this.bus.addMemberSync(row.group_id, payload.args),
      member_model: () => this.bus.applyMemberModel(row.group_id, payload.args.member, payload.args.model ? {
        model_provider: payload.args.model_provider ?? null,
        model: payload.args.model,
        reasoning_effort: payload.args.reasoning_effort ?? null,
      } : null),
    });
    const deliverOutcome = /** @param {string} text */ text => {
      if (row.panel_agent_id) return this.bus.enqueuePanelPrivateAnswer(row.panel_agent_id, text);
      const message = messagesAgg.append(this.bus.store, row.group_id, 'user', row.member_id, 'send', text, row.message_id);
      this.bus.emit('message', message);
      queueMicrotask(() => this.bus.pump());
      return message;
    };
    // 先落账再执行,避免执行中的控制者变更收尾把本行误判为待取消。
    this.bus.store.setInteractionState(row.id, 'answered', answer);
    const decidedView = interactionView(this.bus.store.interaction(row.id));
    this.emitQueueChange(decidedView, 'resolved');
    if (row.kind === 'group_delete' && answer.approved) {
      // 删除会级联清除卡片和发起会话；只等待结果，不投递成功消息。
      return this.bus.deleteGroup(row.group_id).then(() => decidedView, error => {
        this.bus.store.setInteractionState(row.id, 'failed', null, null, error.message);
        this.bus.deliverOutcomeSafe(row, deliverOutcome, `${payload.text}:用户已同意,但执行失败:${error.message}`);
        throw error;
      });
    }
    if (row.kind === 'member_policy' && answer.approved) {
      // 权限调整要重算宿主策略并清理旧会话，必须等 Promise 完成后再宣布生效；
      // 只转发卡片里显式携带的字段，缺省字段保留成员当前值。
      const args = payload.args ?? {};
      /** @type {Record<string, unknown>} */
      const patch = {};
      for (const key of ['policyCeiling', 'allowShell', 'allowBrowser']) {
        if (Object.hasOwn(args, key)) patch[key] = args[key];
      }
      // 保持其他卡类型同步返回视图(HTTP 答复接口直接回包)；权限卡是异步落库的，
      // 用闭包等待结果，失败要记录 failed 状态并把原因回报给发起会话。
      const apply = async () => {
        try {
          await this.bus.applyMemberPolicy(row.group_id, args.member, patch);
          this.bus.deliverOutcomeSafe(row, deliverOutcome, `${payload.text}:用户已同意,已生效。`);
          return interactionView(this.bus.store.interaction(row.id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.bus.store.setInteractionState(row.id, 'failed', null, null, message);
          this.bus.deliverOutcomeSafe(row, deliverOutcome, `${payload.text}:用户已同意,但执行失败:${message}`);
          throw error;
        }
      };
      return apply();
    }
    let outcome;
    if (!answer.approved) {
      outcome = `${payload.text}:用户已拒绝。`;
    } else {
      try {
        executors[row.kind]();
      } catch (error) {
        this.bus.store.setInteractionState(row.id, 'failed', null, null, /** @type {Error} */ (error).message);
        this.bus.deliverOutcomeSafe(row, deliverOutcome, `${payload.text}:用户已同意,但执行失败:${/** @type {Error} */ (error).message}`);
        throw error;
      }
      outcome = `${payload.text}:用户已同意,已生效。`;
    }
    this.bus.deliverOutcomeSafe(row, deliverOutcome, outcome);
    return row.kind === 'group_delete' ? decidedView : interactionView(this.bus.store.interaction(row.id));
  }
  /** @param {Record<string, any>} row @param {(text: string) => unknown} deliver @param {string} text */
  deliverOutcomeSafe(row, deliver, text) {
    try { deliver(text); } catch (error) {
      // 群删除等场景下发起会话可能已不存在;结果以卡片状态为准。
      if (!this.bus.closing) console.warn(`互动结果投递失败: ${/** @type {Error} */ (error).message}`);
    }
  }
  /** @param {Record<string, any>} member @param {string} text */
  memberInteractionAnchor(member, text) {
    const message = messagesAgg.append(this.bus.store, member.group_id, member.id, 'user', 'send', text);
    this.bus.emit('message', message);
    return message;
  }
  /** @param {Record<string, any>} member @param {Record<string, any>} endpoint @param {Record<string, any> | null} origin @param {string} kind @param {string} text @param {object} args */
  requestGroupAction(member, endpoint, origin, kind, text, args) {
    return this.requestActionCard({
      requesterKind: 'member',
      requesterId: member.id,
      groupId: member.group_id,
      endpoint,
      origin,
      kind,
      text,
      args,
      anchor: anchorText => {
        const message = this.memberInteractionAnchor(member, anchorText);
        return { groupId: member.group_id, messageId: message.id, panelMessageId: null };
      },
    });
  }
  /** 动作卡统一入口:成员与 Panel 共用同一套「同主体去重 + 锚点 + 建卡」;
   *  同主体同文案复用 pending 卡,同主体不同文案以「请求内容已变化」取消旧卡。
   *  @param {{ requesterKind: 'member' | 'panel_agent', requesterId: string, groupId: string, endpoint: Record<string, any>, origin: Record<string, any> | null, kind: string, text: string, args: object, anchor: (anchorText: string) => { groupId?: string | null, messageId: string | null, panelMessageId: string | null }}} spec */
  requestActionCard({ requesterKind, requesterId, groupId, endpoint, origin, kind, text, args, anchor }) {
    const subject = actionSubjectKey(kind, args);
    const requesterColumn = requesterKind === 'member' ? 'member_id' : 'panel_agent_id';
    const existing = this.bus.store.all(
      `SELECT * FROM interactions WHERE ${requesterColumn}=? AND group_id=? AND kind=? AND state='pending' ORDER BY created DESC`,
      requesterId,
      groupId,
      kind,
    ).map(row => ({ row, payload: JSON.parse(row.payload) }))
      .find(item => actionSubjectKey(kind, item.payload.args) === subject);
    if (existing) {
      if (existing.payload.text === text) return interactionView(existing.row);
      this.bus.store.setInteractionState(existing.row.id, 'cancelled', null, null, '请求内容已变化');
    }
    const anchorRow = anchor(text);
    const row = this.bus.store.createInteraction({
      id: randomUUID(),
      groupId: anchorRow.groupId ?? groupId,
      ...(requesterKind === 'member' ? { memberId: requesterId } : { panelAgentId: requesterId }),
      endpointId: endpoint.id,
      context: endpoint.context,
      turnId: origin?.turnId ?? '',
      callId: origin?.callId ?? randomUUID(),
      messageId: anchorRow.messageId,
      panelMessageId: anchorRow.panelMessageId,
      kind,
      payload: { kind, text, args, cardOnly: true },
    });
    const createdView = interactionView(row);
    this.emitQueueChange(createdView, 'added');
    return createdView;
  }
}
