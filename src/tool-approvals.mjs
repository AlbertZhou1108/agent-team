import { randomUUID } from 'node:crypto';
import {
  classifyToolAction,
  decideToolApproval,
  applyApprovalDecision,
  cancelPendingApprovalsForTurn,
} from './core/approval-decisions.mjs';
import { interactionView } from './interactions.mjs';
import * as toolApprovalsAgg from './aggregates/tool-approvals.mjs';

export const APPROVAL_REQUEST_TOOL_SCHEMA = Object.freeze({
  name: 'approval_request',
  description: '框架受控运行时工具审批入口：高危操作需人工确认时由 Claude Code --permission-prompt-tool 调用并阻塞等待允许或拒绝决定。',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string', description: '待审批工具名（如 Bash / Edit / Write）' },
      input: { type: 'object', description: '待审批工具的输入参数' },
      tool_use_id: { type: 'string', description: '可选原生调用标识' },
      reason: { type: 'string', description: '可选审批说明' },
    },
    required: ['tool_name', 'input'],
    additionalProperties: true,
  },
});

export class ToolApprovals {
  /** @param {import('./bus.mjs').Bus} bus */
  constructor(bus) {
    this.bus = bus;
    /** @type {Map<string, { resolve: (verdict: { allow: boolean, decision?: string, state?: string, cancelled?: boolean }) => void }>} */
    this.waiters = new Map();
    /**
     * 纯内存会话级允许表：绑定 conversationId；会话重置/成员重建/服务重启后自动清空。
     * @type {Map<string, { allowFileWrite: boolean, shellPrefixes: Set<string> }>}
     */
    this.sessionAllowlists = new Map();
  }

  recoverOnStart() {
    toolApprovalsAgg.cancelOrphanedPending(this.bus.store);
  }

  clearSessionAllowlist(conversationId) {
    if (!conversationId) return;
    this.sessionAllowlists.delete(conversationId);
  }

  clearSessionAllowlistForMember(memberId) {
    if (!memberId) return;
    for (const row of this.bus.store.all('SELECT id FROM conversations WHERE member_id=?', memberId)) {
      this.sessionAllowlists.delete(row.id);
    }
  }

  clearSessionAllowlistForPanelAgent(panelAgentId, { privateOnly = false } = {}) {
    if (!panelAgentId) return;
    const rows = privateOnly
      ? this.bus.store.all("SELECT id FROM conversations WHERE panel_agent_id=? AND context='private'", panelAgentId)
      : this.bus.store.all('SELECT id FROM conversations WHERE panel_agent_id=?', panelAgentId);
    for (const row of rows) this.sessionAllowlists.delete(row.id);
  }

  clearSessionAllowlistForGroup(groupId) {
    if (!groupId) return;
    for (const row of this.bus.store.all('SELECT id FROM conversations WHERE group_id=?', groupId)) {
      this.sessionAllowlists.delete(row.id);
    }
  }

  clearAllSessionAllowlists() {
    this.sessionAllowlists.clear();
  }

  resolveActorName(row) {
    if (row.member_id) {
      return this.bus.store.get('SELECT name FROM members WHERE id=?', row.member_id)?.name ?? row.member_id;
    }
    if (row.panel_agent_id) {
      return this.bus.store.get('SELECT name FROM panel_agents WHERE id=?', row.panel_agent_id)?.name ?? row.panel_agent_id;
    }
    return 'Agent';
  }

  view(row) {
    if (!row) return null;
    let detail;
    try { detail = JSON.parse(row.detail); } catch { detail = {}; }
    return {
      id: row.id,
      kind: 'tool_approval',
      queueKind: 'tool_approval',
      groupId: row.group_id ?? null,
      memberId: row.member_id ?? null,
      panelAgentId: row.panel_agent_id ?? null,
      actorName: this.resolveActorName(row),
      conversationId: row.conversation_id,
      turnId: row.turn_id,
      callId: row.call_id,
      host: row.host,
      toolKind: row.tool_kind,
      toolName: row.tool_name,
      summary: row.summary,
      detail,
      state: row.state,
      reason: row.reason ?? null,
      created: row.created,
      resolved: row.resolved ?? null,
    };
  }

  grantSessionPermission(conversationId, grant) {
    if (!conversationId || !grant) return;
    let entry = this.sessionAllowlists.get(conversationId);
    if (!entry) {
      entry = { allowFileWrite: false, shellPrefixes: new Set() };
      this.sessionAllowlists.set(conversationId, entry);
    }
    if (grant.kind === 'file_write') entry.allowFileWrite = true;
    else if (grant.kind === 'shell' && grant.prefix) entry.shellPrefixes.add(grant.prefix);
  }

  async requestApproval({
    conversation,
    actor,
    groupId = null,
    turnId,
    callId,
    host,
    toolName,
    toolKind = null,
    summary,
    detail = {},
    command = null,
    filePath = null,
    filePaths = null,
    allowedRoots = [],
    approvalMode = 'auto',
    approvalSupported = true,
    signal = null,
  }) {
    const classified = classifyToolAction({ toolName, toolKind });
    const verdict = decideToolApproval({
      approvalMode,
      approvalSupported,
      toolKind: classified,
      command,
      filePath,
      filePaths,
      allowedRoots,
      sessionAllowlist: this.sessionAllowlists.get(conversation.id) ?? null,
    });
    if (verdict.action === 'allow') {
      return { allow: true, decision: 'auto', reason: verdict.reason };
    }
    if (signal?.aborted) {
      return { allow: false, decision: 'cancelled', cancelled: true, reason: '回合已中断' };
    }
    const id = randomUUID();
    const created = new Date().toISOString();
    const storedDetail = {
      ...detail,
      command,
      filePath,
      ...(Array.isArray(filePaths) && filePaths.length ? { filePaths } : {}),
      allowedRoots,
      allowSessionEligible: verdict.allowSessionEligible === true,
      allowSessionPrefix: verdict.allowSessionPrefix ?? null,
    };
    const row = toolApprovalsAgg.insert(this.bus.store, {
      id,
      groupId,
      memberId: conversation.owner_kind === 'member' ? (conversation.member_id ?? actor?.id ?? null) : null,
      panelAgentId: conversation.owner_kind === 'panel_agent' ? (conversation.panel_agent_id ?? actor?.id ?? null) : null,
      conversationId: conversation.id,
      turnId,
      callId,
      host: host ?? actor?.host ?? 'unknown',
      toolKind: classified,
      toolName,
      summary: summary || toolName || classified,
      detail: storedDetail,
      state: 'pending',
      created,
    });
    const itemView = this.view(row);
    this.bus.eventSink.emitPendingQueueUpdate({
      scope: groupId ? 'team' : 'panel-private',
      groupId,
      conversationId: conversation.id,
      action: 'added',
      id: row.id,
      item: itemView,
    });

    // 无自动倒计时：等待用户显式决定或回合被停止/纠偏取消。
    return new Promise(resolve => {
      const onAbort = () => {
        this.cancelForTurn(turnId, '回合已停止或被打断');
      };
      const finish = result => {
        signal?.removeEventListener('abort', onAbort);
        this.waiters.delete(id);
        resolve(result);
      };
      this.waiters.set(id, { resolve: finish });
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  resolveApproval(id, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'decision')) {
      throw Object.assign(new Error('审批参数无效，仅支持 decision'), { status: 400 });
    }
    const row = toolApprovalsAgg.byId(this.bus.store, id);
    if (!row) {
      throw Object.assign(new Error('审批请求不存在'), { status: 404, code: 'APPROVAL_NOT_FOUND' });
    }
    let detail;
    try { detail = JSON.parse(row.detail); } catch { detail = {}; }
    const verdict = applyApprovalDecision({
      currentState: row.state,
      decision: body.decision,
      toolKind: row.tool_kind,
      command: detail.command ?? null,
      filePath: detail.filePath ?? null,
      filePaths: Array.isArray(detail.filePaths) ? detail.filePaths : null,
      allowedRoots: Array.isArray(detail.allowedRoots) ? detail.allowedRoots : [],
    });
    if (!verdict.ok) {
      throw Object.assign(new Error(verdict.reason), { status: verdict.status, code: verdict.code });
    }
    const updated = toolApprovalsAgg.resolvePending(this.bus.store, id, { state: verdict.nextState });
    if (!updated) {
      throw Object.assign(new Error('审批请求已被处理'), { status: 409, code: 'APPROVAL_NOT_PENDING' });
    }
    if (verdict.sessionGrant) {
      this.grantSessionPermission(row.conversation_id, verdict.sessionGrant);
    }
    const waiter = this.waiters.get(id);
    if (waiter) {
      waiter.resolve({ allow: verdict.allow, decision: body.decision, state: verdict.nextState });
    }
    this.bus.eventSink.emitPendingQueueUpdate({
      scope: updated.group_id ? 'team' : 'panel-private',
      groupId: updated.group_id ?? null,
      conversationId: updated.conversation_id,
      action: 'resolved',
      id: updated.id,
      state: verdict.nextState,
    });
    // 处理后直接移除抽屉条目，不向主消息流追加回执。
    return { approval: this.view(updated) };
  }

  cancelForTurn(turnId, reason = '回合已停止或被打断') {
    if (!turnId) return [];
    const pendingRows = toolApprovalsAgg.pendingForTurn(this.bus.store, turnId);
    const cancellations = cancelPendingApprovalsForTurn(pendingRows, turnId);
    const resolvedAt = new Date().toISOString();
    const cancelledIds = [];
    for (const entry of cancellations) {
      const updated = toolApprovalsAgg.resolvePending(this.bus.store, entry.id, {
        state: entry.nextState,
        reason,
        resolved: resolvedAt,
      });
      const waiter = this.waiters.get(entry.id);
      if (waiter) {
        waiter.resolve(entry.hostDecision);
      }
      if (updated) {
        cancelledIds.push(updated.id);
        this.bus.eventSink.emitPendingQueueUpdate({
          scope: updated.group_id ? 'team' : 'panel-private',
          groupId: updated.group_id ?? null,
          conversationId: updated.conversation_id,
          action: 'cancelled',
          id: updated.id,
          state: 'cancelled',
        });
      }
    }
    return cancelledIds;
  }

  async handleClaudePermissionPrompt({ endpointId, turnId, args }) {
    const live = this.bus.running.get(endpointId);
    if (!live || (turnId && live.turnId !== turnId)) {
      throw new Error('工具审批不属于当前执行回合');
    }
    const toolName = String(args?.tool_name ?? args?.toolName ?? '');
    const input = args?.input && typeof args.input === 'object' && !Array.isArray(args.input) ? args.input : {};
    const command = typeof input.command === 'string' ? input.command : null;
    const rawPath = input.file_path ?? input.filePath ?? input.path ?? input.notebook_path ?? null;
    const filePath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : null;
    const summary = command || (filePath ? `修改文件 ${filePath}` : toolName || '高危工具调用');
    const verdict = await this.requestApproval({
      conversation: live.endpoint,
      actor: live.actor,
      groupId: live.endpoint.group_id ?? null,
      turnId: live.turnId,
      callId: String(args?.tool_use_id ?? randomUUID()),
      host: live.actor?.host ?? 'claude',
      toolName,
      summary,
      detail: { input, reason: args?.reason ?? null },
      command,
      filePath,
      allowedRoots: live.workspace ? [live.workspace] : [],
      approvalMode: live.policy?.approvalMode ?? 'auto',
      approvalSupported: true,
      signal: live.abort?.signal ?? null,
    });
    if (verdict.allow) {
      return { behavior: 'allow', updatedInput: input };
    }
    return {
      behavior: 'deny',
      message: verdict.cancelled ? '操作已被用户停止或打断' : '用户拒绝执行该高危工具调用',
    };
  }

  pendingQueue({ groupId = null, panelPrivate = false } = {}) {
    let interactions = [];
    let approvals = [];
    if (groupId) {
      this.bus.store.group(groupId);
      interactions = this.bus.store.interactions(groupId)
        .filter(row => row.state === 'pending')
        .map(row => ({ ...interactionView(row), queueKind: 'interaction' }));
      approvals = toolApprovalsAgg.pendingForGroup(this.bus.store, groupId)
        .map(row => this.view(row));
    } else if (panelPrivate) {
      const agent = this.bus.panelAgent();
      if (!agent) return { count: 0, items: [] };
      interactions = this.bus.store.panelInteractions()
        .filter(row => row.state === 'pending' && !row.group_id)
        .map(row => ({ ...interactionView(row), queueKind: 'interaction' }));
      approvals = toolApprovalsAgg.pendingForPanelPrivate(this.bus.store, agent.id)
        .map(row => this.view(row));
    }
    const items = [...interactions, ...approvals]
      .sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')));
    return { count: items.length, items };
  }
}
