// tool_approvals 聚合：实时高危工具审批记录的落库、状态流转与待处理查询。
// 会话级「本会话允许同类」白名单刻意不落库（仅驻服务端内存）。

/** @param {any} store @param {Record<string, any>} row */
export function insert(store, row) {
  store.run(
    `INSERT INTO tool_approvals(
      id,group_id,member_id,panel_agent_id,conversation_id,turn_id,call_id,host,
      tool_kind,tool_name,summary,detail,state,reason,receipt_text,created,resolved
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    row.id,
    row.groupId ?? null,
    row.memberId ?? null,
    row.panelAgentId ?? null,
    row.conversationId,
    row.turnId,
    row.callId,
    row.host,
    row.toolKind,
    row.toolName,
    row.summary,
    JSON.stringify(row.detail ?? {}),
    row.state ?? 'pending',
    row.reason ?? null,
    row.receiptText ?? null,
    row.created,
    row.resolved ?? null,
  );
  return byId(store, row.id);
}

/** @param {any} store @param {string} id */
export function byId(store, id) {
  return store.get('SELECT * FROM tool_approvals WHERE id=?', id) ?? null;
}

/** @param {any} store @param {string} groupId */
export function pendingForGroup(store, groupId) {
  return store.all(
    "SELECT * FROM tool_approvals WHERE group_id=? AND state='pending' ORDER BY created ASC, rowid ASC",
    groupId,
  );
}

/** @param {any} store @param {string} panelAgentId */
export function pendingForPanelPrivate(store, panelAgentId) {
  return store.all(
    "SELECT * FROM tool_approvals WHERE panel_agent_id=? AND group_id IS NULL AND state='pending' ORDER BY created ASC, rowid ASC",
    panelAgentId,
  );
}

/** @param {any} store @param {string} conversationId */
export function pendingForConversation(store, conversationId) {
  return store.all(
    "SELECT * FROM tool_approvals WHERE conversation_id=? AND state='pending' ORDER BY created ASC, rowid ASC",
    conversationId,
  );
}

/** @param {any} store @param {string} turnId */
export function pendingForTurn(store, turnId) {
  return store.all(
    "SELECT * FROM tool_approvals WHERE turn_id=? AND state='pending' ORDER BY created ASC, rowid ASC",
    turnId,
  );
}

/** @param {any} store @param {string} id @param {{ state: string, reason?: string|null, resolved?: string }} patch */
export function resolvePending(store, id, { state, reason = null, resolved = new Date().toISOString() }) {
  const result = store.run(
    "UPDATE tool_approvals SET state=?,reason=?,resolved=? WHERE id=? AND state='pending'",
    state,
    reason,
    resolved,
    id,
  );
  if (!result.changes) return null;
  return byId(store, id);
}

/** 总线启动恢复：重启后原阻塞等待句柄已消失，孤儿 pending 审批统一自动取消。 */
/** @param {any} store @param {string} [resolved] */
export function cancelOrphanedPending(store, resolved = new Date().toISOString()) {
  return store.run(
    "UPDATE tool_approvals SET state='cancelled',reason='总线重启，待审批请求已自动取消',resolved=? WHERE state='pending'",
    resolved,
  );
}
