// teams 聚合:团队(groups)、成员(members)、历史角色名(role_names)、主控
// (team_lead_controllers)、任务面板(agent_tasks)与团队创建幂等(operation_records)
// 的不变式边界。业务模块只通过本模块读写这些表,不再各自拼 SQL;分析型查询仍可用 store.all。
// 所有函数接收 store,不持有全局状态。
//
// 不变式:
// - 团队是硬删除:成员/会话/消息按外键级联,删除前无外键引用由调用方清理(见 group-lifecycle);
// - 成员名在组内唯一:role_names 记录历史规范化名字,成员移除后名字也不释放;
// - team_lead_controllers 每团队至多一行,revision 单调递增(状态迁移处 +1);
// - agent_tasks 每 (owner_id, group_id) 至多一行,空列表等价于删除;
// - operation_records(scope='group-create') 按 client_key 幂等,ref 指向已建团队;
// - workspace 只有一个生效目录(groups.workspace);workspace_pending 是独立的
//   「等旧回合结算再切」状态,不是生效目录的影子,应用时一并清空并 bump revision。

// --- groups -----------------------------------------------------------------

/** 全部团队,按创建时间升序(工具 groups 列表用)。 */
export function groupsAll(store) {
  return store.all('SELECT * FROM groups ORDER BY created');
}

/** 团队存在性检查(不抛错,供 404 判断)。 */
export function groupExists(store, groupId) {
  return Boolean(store.get('SELECT 1 FROM groups WHERE id=?', groupId));
}

/** 建群行:lead 先写 NULL,成员落库后再回填(避免循环外键顺序问题)。 */
export function insertGroup(store, { id, name, workspace, created, charter, policy, allowShell, workflowTemplate = null, approvalMode = 'auto' }) {
  return store.run(
    'INSERT INTO groups(id,name,workspace,lead,created,charter,policy,allow_shell,workflow_template,approval_mode) VALUES(?,?,?,?,?,?,?,?,?,?)',
    id, name, workspace, null, created, charter, policy, allowShell, workflowTemplate ?? null, approvalMode ?? 'auto',
  );
}

export function updateGroupApprovalMode(store, groupId, approvalMode) {
  return store.run('UPDATE groups SET approval_mode=? WHERE id=?', approvalMode, groupId);
}

export function setGroupLead(store, groupId, memberId) {
  return store.run('UPDATE groups SET lead=? WHERE id=?', memberId, groupId);
}

export function updateGroupState(store, groupId, state) {
  return store.run('UPDATE groups SET state=? WHERE id=?', state, groupId);
}

/** 团队回执的最新 seq(面板启动基线用)。 */
export function latestReceiptSeq(store) {
  return store.get('SELECT COALESCE(MAX(seq),0) AS seq FROM team_request_receipts').seq;
}

// --- members ----------------------------------------------------------------

/** 团队当前有效成员,按加入顺序(rowid)。 */
export function activeMembers(store, groupId) {
  return store.all('SELECT * FROM members WHERE group_id=? AND removed IS NULL ORDER BY rowid', groupId);
}

export function findMember(store, groupId, memberId) {
  return store.get('SELECT * FROM members WHERE group_id=? AND id=? AND removed IS NULL', groupId, memberId) ?? null;
}

/** 按历史角色名(规范化后的 key)解析成员。 */
export function findMemberByRoleName(store, groupId, nameKey) {
  return store.get(
    `SELECT m.* FROM members m JOIN role_names r ON r.member_id=m.id
     WHERE m.group_id=? AND m.removed IS NULL AND r.name_key=?`,
    groupId, nameKey,
  ) ?? null;
}

/** 跨团队按 id 取仍有效的成员(主控交还时校验原主 Agent)。 */
export function activeMemberById(store, memberId) {
  return store.get('SELECT * FROM members WHERE id=? AND removed IS NULL', memberId) ?? null;
}

/** 成员落库:模型选择、策略字段与工作区隔离字段均可缺省(继承群策略/宿主默认/共享主工作区)。 */
export function insertMember(store, {
  id, groupId, name, host, role, selection = null, policyCeiling = null, allowShell = null, allowBrowser = false,
  workspaceMode = 'inherit', worktreePath = null, worktreeBranch = null, approvalMode = null,
}) {
  return store.run(
    `INSERT INTO members(
      id,group_id,name,host,role,model_provider,model,reasoning_effort,
      policy_ceiling,allow_shell,allow_browser,workspace_mode,worktree_path,worktree_branch,approval_mode
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, groupId, name, host, role,
    selection?.model_provider ?? null, selection?.model ?? null, selection?.reasoning_effort ?? null,
    policyCeiling ?? null,
    allowShell === null || allowShell === undefined ? null : (allowShell ? 1 : 0),
    allowBrowser ? 1 : 0,
    workspaceMode ?? 'inherit',
    worktreePath ?? null,
    worktreeBranch ?? null,
    approvalMode ?? null,
  );
}

export function updateMemberModel(store, memberId, selection) {
  return store.run(
    'UPDATE members SET model_provider=?,model=?,reasoning_effort=? WHERE id=?',
    selection?.model_provider ?? null, selection?.model ?? null, selection?.reasoning_effort ?? null, memberId,
  );
}

export function updateMemberProfile(store, memberId, profile) {
  return store.run('UPDATE members SET profile=? WHERE id=?', profile, memberId);
}

/** 成员移除是软删除:历史消息、角色名与回合仍保留。 */
export function markMemberRemoved(store, memberId, removed = new Date().toISOString()) {
  return store.run('UPDATE members SET removed=? WHERE id=?', removed, memberId);
}

/** 名称是否已被本团队历史占用(成员移除后也不释放)。 */
export function roleNameTaken(store, groupId, nameKey) {
  return Boolean(store.get('SELECT 1 FROM role_names WHERE group_id=? AND name_key=?', groupId, nameKey));
}

// --- 主控(team_lead_controllers) -------------------------------------------

/** 团队主控行;没有行表示默认由 groups.lead 担任。 */
export function controllerAssignment(store, groupId) {
  return store.get('SELECT * FROM team_lead_controllers WHERE group_id=?', groupId) ?? null;
}

/** 接管:Panel Agent 成为 active 主控,记录原主 Agent 以便交还。 */
export function promoteToPanelController(store, { groupId, panelAgentId, originalLeadId, now }) {
  return store.run(
    `INSERT INTO team_lead_controllers(group_id,controller_kind,controller_id,state,original_lead_id,revision,updated)
     VALUES(?,'panel_agent',?,'active',?,1,?)
     ON CONFLICT(group_id) DO UPDATE SET controller_kind='panel_agent',controller_id=excluded.controller_id,state='active',original_lead_id=excluded.original_lead_id,revision=revision+1,updated=excluded.updated`,
    groupId, panelAgentId, originalLeadId, now,
  );
}

/** 交还:主控回到成员,清空 original_lead_id,revision +1。 */
export function handbackToMember(store, { groupId, memberId, now }) {
  return store.run(
    "UPDATE team_lead_controllers SET controller_kind='member',controller_id=?,state='active',original_lead_id=NULL,revision=revision+1,updated=? WHERE group_id=?",
    memberId, now, groupId,
  );
}

/** 建群时由 Panel Agent 直接担任主控(无原主 Agent)。 */
export function insertPanelController(store, { groupId, panelAgentId, now }) {
  return store.run(
    "INSERT INTO team_lead_controllers(group_id,controller_kind,controller_id,state,original_lead_id,revision,updated) VALUES(?,'panel_agent',?,'active',NULL,1,?)",
    groupId, panelAgentId, now,
  );
}

/** 外部主控建群或接管时直接写 assignment；groups.lead 可以为空。 */
export function insertExternalController(store, { groupId, principalId, bindingId, now }) {
  return store.run(
    "INSERT INTO team_lead_controllers(group_id,controller_kind,controller_id,controller_binding_id,state,original_lead_id,revision,updated) VALUES(?,'external_agent',?,?,'active',NULL,1,?)",
    groupId, principalId, bindingId, now,
  );
}

// --- workspace 跟随(ADR 0012) ----------------------------------------------
// 团队 workspace 的行级写点。何时 pending、何时立即生效、以及成员会话失效,
// 由 external-control 聚合的切换流程决定;这里只提供单一写入口,保证 revision
// 与 events 不被绕过。

/** 生效目录写点:revision 单调递增,并清掉待定状态(pending 与生效互斥)。 */
export function setGroupWorkspace(store, { groupId, workspace }) {
  const row = store.get('SELECT workspace_revision FROM groups WHERE id=?', groupId);
  if (!row) throw new Error('群不存在');
  const revision = Number(row.workspace_revision ?? 0) + 1;
  store.run(
    'UPDATE groups SET workspace=?,workspace_pending=NULL,workspace_revision=? WHERE id=?',
    workspace, revision, groupId,
  );
  return revision;
}

/** 待定目录写点:不触碰生效目录;旧目录回合结算前派发由守卫拦下。 */
export function setGroupPendingWorkspace(store, { groupId, workspace }) {
  return store.run('UPDATE groups SET workspace_pending=? WHERE id=?', workspace, groupId).changes > 0;
}

export function insertWorkspaceEvent(store, { groupId, kind, fromPath = null, toPath = null, revision = null, detail = null, created }) {
  return store.run(
    'INSERT INTO workspace_events(group_id,kind,from_path,to_path,revision,detail,created) VALUES(?,?,?,?,?,?,?)',
    groupId, kind, fromPath, toPath, revision, detail, created,
  );
}

export function workspaceEvents(store, groupId, { after = 0, limit = 50 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return store.all(
    `SELECT seq,kind,from_path,to_path,revision,detail,created FROM workspace_events
     WHERE group_id=? AND seq>? ORDER BY seq LIMIT ?`,
    groupId, after, capped,
  );
}

/** 待定切换守卫:存在待定切换即阻止该团队的新派发,直到结算完成。 */
export function hasPendingWorkspace(store, groupId) {
  return Boolean(store.get('SELECT 1 FROM groups WHERE id=? AND workspace_pending IS NOT NULL', groupId));
}

/** 结算扫描:全部带待定切换的团队(pump 每轮先尝试结算)。 */
export function pendingWorkspaceGroups(store) {
  return store.all('SELECT id,workspace_pending FROM groups WHERE workspace_pending IS NOT NULL');
}

// --- 任务面板(agent_tasks) -------------------------------------------------

/** 写任务列表:非空 upsert,空列表删除该 owner 的行。revision 记录写入时的控制者版本。 */
export function setAgentTasks(store, { ownerId, groupId, tasks, updated, revision = 0 }) {
  if (tasks.length) {
    return store.run(
      'INSERT INTO agent_tasks(owner_id,group_id,tasks,updated,revision) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,group_id) DO UPDATE SET tasks=excluded.tasks,updated=excluded.updated,revision=excluded.revision',
      ownerId, groupId, JSON.stringify(tasks), updated, revision,
    );
  }
  return store.run('DELETE FROM agent_tasks WHERE owner_id=? AND group_id=?', ownerId, groupId);
}

/** 团队任务面板投影(原始行,owner_kind 由调用方补)。 */
export function agentTasksForGroup(store, groupId) {
  return store.all('SELECT owner_id,group_id,tasks,updated,revision FROM agent_tasks WHERE group_id=? ORDER BY updated DESC', groupId);
}

/** 计划事件:任期冻结快照或步骤取消墓碑。 */
export function insertPlanEvent(store, { id, groupId, planId, kind, ownerId = null, revision = null, payload, created }) {
  return store.run(
    'INSERT INTO plan_events(id,group_id,plan_id,kind,owner_id,revision,payload,created) VALUES(?,?,?,?,?,?,?,?)',
    id, groupId, planId, kind, ownerId, revision, JSON.stringify(payload), created,
  );
}

/** 某团队的全部计划事件(按时间倒序,调用方自行按 kind 过滤)。 */
export function planEventsForGroup(store, groupId) {
  return store.all('SELECT plan_id,kind,owner_id,revision,payload,created FROM plan_events WHERE group_id=? ORDER BY created DESC', groupId);
}

/** 读取某份历史计划的冻结快照;没有则返回 null。 */
export function frozenPlan(store, groupId, planId) {
  return store.get(
    "SELECT payload FROM plan_events WHERE group_id=? AND plan_id=? AND kind='frozen' ORDER BY created DESC LIMIT 1",
    groupId, planId,
  ) ?? null;
}

// --- 团队创建幂等(operation_records) ---------------------------------------

/** 建群请求编号回读;有行说明同编号已处理(可能已删除)。 */
export function groupCreateOperation(store, operationId) {
  return store.get("SELECT * FROM operation_records WHERE scope='group-create' AND client_key=?", operationId) ?? null;
}

export function recordGroupCreate(store, { operationId, payload, groupId, created }) {
  return store.run(
    "INSERT INTO operation_records(scope,scope_id,client_key,payload,ref,created) VALUES('group-create','',?,?,?,?)",
    operationId, payload, groupId, created,
  );
}

/** 成员级策略写点:NULL 表示继承群策略;布尔开关按 INTEGER 0/1 落库。越级校验由调用方负责。 */
export function updateMemberPolicy(store, { memberId, policyCeiling = null, allowShell = null, allowBrowser = false, approvalMode }) {
  if (approvalMode === undefined) {
    return store.run(
      'UPDATE members SET policy_ceiling=?,allow_shell=?,allow_browser=? WHERE id=?',
      policyCeiling ?? null,
      allowShell === null || allowShell === undefined ? null : (allowShell ? 1 : 0),
      allowBrowser ? 1 : 0,
      memberId,
    );
  }
  return store.run(
    'UPDATE members SET policy_ceiling=?,allow_shell=?,allow_browser=?,approval_mode=? WHERE id=?',
    policyCeiling ?? null,
    allowShell === null || allowShell === undefined ? null : (allowShell ? 1 : 0),
    allowBrowser ? 1 : 0,
    approvalMode ?? null,
    memberId,
  );
}

/** 成员级工作区隔离写点:仅在工作树创建或显式移除后切换模式/路径/分支。 */
export function updateMemberWorkspace(store, { memberId, workspaceMode = 'inherit', worktreePath = null, worktreeBranch = null }) {
  return store.run(
    'UPDATE members SET workspace_mode=?,worktree_path=?,worktree_branch=? WHERE id=?',
    workspaceMode, worktreePath ?? null, worktreeBranch ?? null, memberId,
  );
}

export function setMemberPendingRollbackNotice(store, memberId, notice) {
  return store.run('UPDATE members SET pending_rollback_notice=? WHERE id=?', notice ?? null, memberId);
}

export function clearMemberPendingRollbackNotice(store, memberId) {
  return store.run('UPDATE members SET pending_rollback_notice=NULL WHERE id=?', memberId);
}

// --- Worktree 存档点（ADR 0017） --------------------------------------------

export function insertWorktreeCheckpoint(store, {
  id, groupId, memberId, turnId = null, kind, refName, commitSha, treeSha, baseHeadSha,
  summary = '', changedFilesCount = 0, created = new Date().toISOString(),
}) {
  return store.run(
    `INSERT INTO worktree_checkpoints(
      id,group_id,member_id,turn_id,kind,ref_name,commit_sha,tree_sha,base_head_sha,summary,changed_files_count,created
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, groupId, memberId, turnId ?? null, kind, refName, commitSha, treeSha, baseHeadSha,
    String(summary ?? ''), Number(changedFilesCount) || 0, created,
  );
}

export function listWorktreeCheckpoints(store, groupId, memberId) {
  return store.all(
    'SELECT * FROM worktree_checkpoints WHERE group_id=? AND member_id=? ORDER BY created DESC, rowid DESC',
    groupId, memberId,
  );
}

export function listGroupWorktreeCheckpoints(store, groupId) {
  return store.all(
    'SELECT * FROM worktree_checkpoints WHERE group_id=? ORDER BY created DESC, rowid DESC',
    groupId,
  );
}

export function findWorktreeCheckpoint(store, groupId, memberId, checkpointId) {
  return store.get(
    'SELECT * FROM worktree_checkpoints WHERE group_id=? AND member_id=? AND id=?',
    groupId, memberId, checkpointId,
  ) ?? null;
}

export function latestWorktreeCheckpoint(store, groupId, memberId) {
  return store.get(
    'SELECT * FROM worktree_checkpoints WHERE group_id=? AND member_id=? ORDER BY created DESC, rowid DESC LIMIT 1',
    groupId, memberId,
  ) ?? null;
}

export function deleteWorktreeCheckpointsByIds(store, ids = []) {
  if (!ids.length) return 0;
  let removed = 0;
  store.transaction(() => {
    for (const id of ids) {
      removed += Number(store.run('DELETE FROM worktree_checkpoints WHERE id=?', id).changes ?? 0);
    }
  });
  return removed;
}

export function deleteWorktreeCheckpointsForMember(store, groupId, memberId) {
  return store.run('DELETE FROM worktree_checkpoints WHERE group_id=? AND member_id=?', groupId, memberId);
}

export function deleteWorktreeCheckpointsForGroup(store, groupId) {
  return store.run('DELETE FROM worktree_checkpoints WHERE group_id=?', groupId);
}

/** 角色执行策略写点:能力清单按 JSON 存储,变更与清会话由调用方决定。 */
export function updateMemberExecutionPolicy(store, { memberId, effectivePolicy, capabilities, reason }) {
  return store.run(
    'UPDATE members SET effective_policy=?,capabilities=?,capability_reason=? WHERE id=?',
    effectivePolicy, JSON.stringify(capabilities), reason, memberId,
  );
}

/** 任务面板写点:revision 由调用方生成,保证并发保存不互相覆盖。 */
export function updateAgentTasks(store, { ownerId, groupId, tasks, revision }) {
  return store.run(
    'UPDATE agent_tasks SET tasks=?,revision=? WHERE owner_id=? AND group_id=?',
    JSON.stringify(tasks), revision, ownerId, groupId,
  );
}
