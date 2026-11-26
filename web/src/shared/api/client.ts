import type { PanelMessagePage } from './raw-types';
import type { RuntimeEndpoint, GroupDetail, SessionEndpoint, AgentTasksView } from './raw-types';
import type {
  ArchiveSnapshot,
  DesktopApplicationStatus,
  DesktopInstallResult,
  DesktopVerifyResult,
  AttachmentSettings,
  DispatchSendMode,
  DispatchSettings,
  HostStatus,
  UploadedAttachment,
  Group,
  GroupCommunicationSummary,
  HistoryRow,
  Interaction,
  InteractionAnswer,
  InteractionFlowSubmission,
  Member,
  MessageTrace,
  ModelCatalogResponse,
  ModelPolicy,
  ModelPolicyPreset,
  MessageRow,
  ModelsPage,
  Note,
  NotePage,
  NoteTag,
  Overview,
  PanelAccess,
  PanelAgentState,
  PanelMessage,
  PendingDirective,
  PendingQueueResponse,
  Snapshot,
  WorkflowTemplate,
  MemberWorktreeStatus,
  WorktreeCheckpoint,
  WorktreeMergeResult,
  WorktreeRemoveResult,
  WorktreeRollbackResult,
  WorktreeSettings,
  FilePreviewResult,
  GitReviewFileDiffResponse,
  GitReviewResponse,
  TeamDirectiveReceipt,
  TelemetryConversationResponse,
  TelemetryCoordinationResponse,
  TelemetryMembersResponse,
  TelemetryManagerConversationResponse,
  ThemePackRecord,
  ToolApprovalDecision,
  ToolApprovalQueueItem,
  TurnTrace,
  TurnSummariesResponse,
} from './raw-types';
import type { UserThemePack } from '@/theme/tokens';

/** 服务端主题包行 → 前端包:light/dark JSON 字符串解析失败时丢弃该行(运行时回落内置主题)。 */
function parseThemePackRecord(record: ThemePackRecord): UserThemePack | null {
  try {
    const light = JSON.parse(record.light) as UserThemePack['light'];
    const dark = JSON.parse(record.dark) as UserThemePack['dark'];
    if (!light || typeof light !== 'object' || !dark || typeof dark !== 'object') return null;
    return { id: record.id, name: record.name, light, dark, created: record.created, updated: record.updated };
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string) {
    let parsedMessage = message;
    let parsedCode: string | undefined;
    try {
      const payload = JSON.parse(message) as { error?: unknown; code?: unknown };
      if (payload && typeof payload === 'object') {
        if (typeof payload.error === 'string' && payload.error) parsedMessage = payload.error;
        if (typeof payload.code === 'string' && payload.code) parsedCode = payload.code;
      }
    } catch {
      // 非 JSON 错误体保留原样。
    }
    super(parsedMessage);
    this.name = 'ApiError';
    this.status = status;
    this.code = parsedCode;
  }
}

async function jsonRequest<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  const timeoutMs = path.includes('/install') || path.includes('/directory-picker') ? 330000
    : path.includes('/desktop/verify') ? 180000
      : path.includes('/model-catalog') ? 60000 : init.method === 'POST' ? 60000 : 15000;
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(signal?.reason);
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetch(path, { credentials: 'same-origin', ...init, signal: controller.signal });
    if (!response.ok) throw new ApiError(response.status, await response.text());
    return await response.json() as T;
  } catch (error) {
    if (timedOut) throw new Error(init.method === 'POST'
      ? '请求超时，操作可能仍在执行。请刷新状态确认结果，避免重复提交。'
      : '读取超时，请检查本机服务连接后重试。');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  return jsonRequest<T>(path, { headers: { Accept: 'application/json' } }, signal);
}

async function mutate<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return jsonRequest<T>(path, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
}

/** PATCH/PUT/DELETE 用:DELETE 没有请求体,不能复用 mutate 的固定 POST。 */
async function mutateWith<T>(path: string, method: 'PUT' | 'PATCH' | 'DELETE', body?: unknown): Promise<T> {
  return jsonRequest<T>(path, {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function throwAttachmentError(response: Response): Promise<never> {
  let message = `请求失败(${response.status})`;
  try {
    const payload = (await response.json()) as { code?: string; error?: string };
    if (payload && typeof payload.error === 'string' && payload.error) message = payload.error;
  } catch {
    // 错误体不是 JSON 时保持默认消息。
  }
  throw new ApiError(response.status, message);
}

function query(path: string, values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value != null && value !== '') params.set(key, String(value));
  }
  return `${path}?${params.toString()}`;
}

/** 建群成员输入:host 由前端解析默认宿主后必填;其余字段只在用户显式覆写时出现。 */
export interface GroupMemberInput {
  name: string;
  host: string;
  selection?: { model_provider?: string; model?: string; reasoning_effort?: string };
  /** 成员策略上限,只能比群策略更严;缺省表示继承群策略。 */
  policyCeiling?: string;
  allowShell?: boolean;
  allowBrowser?: boolean;
  workspaceMode?: 'inherit' | 'worktree';
}

/** POST /api/groups 的请求体:旧字段保持兼容,新增成员级覆写全部可选。 */
export interface CreateGroupBody {
  operationId: string;
  name: string;
  workspace: string;
  policy?: string;
  allowShell?: boolean;
  approvalMode?: 'auto' | 'ask';
  lead: GroupMemberInput;
  members: GroupMemberInput[];
  charter?: string;
  workflowTemplate?: string;
}

/** 成员权限收敛请求:null 表示恢复继承,缺省表示不改该字段。 */
export interface MemberPolicyUpdate {
  policyCeiling?: string | null;
  allowShell?: boolean | null;
  allowBrowser?: boolean;
  approvalMode?: 'auto' | 'ask' | null;
}

export const api = {
  groups(signal?: AbortSignal) { return request<Group[]>('/api/groups', signal); },
  archivedGroups(signal?: AbortSignal) { return request<Group[]>('/api/groups?archived=1', signal); },
  directory(signal?: AbortSignal) { return request<Pick<Overview, 'members' | 'actors' | 'panelAgent'>>('/api/directory', signal); },
  group(group: string, signal?: AbortSignal) { return request<GroupDetail>(query('/api/group', { group }), signal); },
  sessions(group: string, signal?: AbortSignal) { return request<Pick<Snapshot, 'endpoints' | 'sessionBindings'>>(query('/api/sessions', { group }), signal); },
  session(group: string, endpoint: string, signal?: AbortSignal) { return request<SessionEndpoint>(query('/api/session', { group, endpoint }), signal); },
  sessionTarget(group: string, member: string, context: string) { return request<SessionEndpoint | null>(query('/api/session-target', { group, member, context })); },
  runtime(group: string, signal?: AbortSignal) { return request<RuntimeEndpoint[]>(query('/api/group-runtime', { group }), signal); },
  homeSummary(signal?: AbortSignal) { return request<RuntimeEndpoint[]>('/api/home-summary', signal); },
  tasks(group: string, signal?: AbortSignal) { return request<AgentTasksView>(query('/api/agent-tasks', { group }), signal); },
  /** 记录「某个会话看到第几号」；服务端只允许前进。 */
  advanceRead(body: { scope: 'group' | 'panel'; scopeId: string; seq: number }) {
    return mutate<{ scope: string; scopeId: string; seq: number }>('/api/read', body);
  },
  dismissWorkbench(items: Array<{ category: 'interaction' | 'waiting:user' | 'waiting:agent' | 'activity:recent' | 'panel:update'; id: string }>) {
    return mutate<{ dismissed: number }>('/api/workbench/dismiss', { items });
  },
  modelPolicy(signal?: AbortSignal) { return request<Overview['modelPolicy']>('/api/model-policy', signal); },
  modelDefaults(signal?: AbortSignal) { return request<Overview['modelPolicyDefaults']>('/api/model-policy/defaults', signal); },

  hostConnections() { return request<HostStatus[]>('/api/hosts/connections'); },
  probeHosts(host?: string) { return mutate<HostStatus[]>('/api/hosts/probe', host ? { host } : {}); },
  service() { return request<{ version: string; directory: string; url: string }>('/api/service'); },
  stopService() { return mutate<{ stopping: boolean }>('/api/service/stop', {}); },
  createGroup(body: CreateGroupBody) { return mutate<Group>('/api/groups', body); },
  /** 团队的主控关系:哪些连接建立过访问、当前谁持有写入席位。 */
  getTeamControllers(groupId: string) {
    return request<Array<{ binding_name: string | null; surface: string | null; active: number; updated: string }>>(`/api/groups/${encodeURIComponent(groupId)}/controllers`);
  },
  hostStatuses() { return request<HostStatus[]>('/api/hosts'); },
  workflowTemplates(signal?: AbortSignal) { return request<WorkflowTemplate[]>('/api/workflow-templates', signal); },
  teamWorktrees(groupId: string, signal?: AbortSignal) {
    return request<MemberWorktreeStatus[]>(`/api/teams/${encodeURIComponent(groupId)}/worktrees`, signal);
  },
  mergeMemberWorktree(groupId: string, memberId: string) {
    return mutate<WorktreeMergeResult>(`/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/worktree/merge`, {});
  },
  removeMemberWorktree(groupId: string, memberId: string, force = false) {
    return mutate<WorktreeRemoveResult>(
      `/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/worktree/remove`,
      force ? { force: true } : {},
    );
  },
  previewTeamFile(groupId: string, filePath: string, memberId?: string, signal?: AbortSignal) {
    return request<FilePreviewResult>(
      query(`/api/teams/${encodeURIComponent(groupId)}/file-preview`, { path: filePath, memberId }),
      signal,
    );
  },
  gitReview(
    groupId: string,
    params: { target?: string; scope?: 'all' | 'uncommitted'; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ) {
    return request<GitReviewResponse>(
      query(`/api/teams/${encodeURIComponent(groupId)}/git-review`, params),
      signal,
    );
  },
  gitReviewFile(
    groupId: string,
    params: { target?: string; path: string; scope?: 'all' | 'uncommitted'; from?: string; to?: string },
    signal?: AbortSignal,
  ) {
    return request<GitReviewFileDiffResponse>(
      query(`/api/teams/${encodeURIComponent(groupId)}/git-review/file`, params),
      signal,
    );
  },
  memberWorktreeCheckpoints(groupId: string, memberId: string, signal?: AbortSignal) {
    return request<WorktreeCheckpoint[]>(
      `/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/worktree/checkpoints`,
      signal,
    );
  },
  rollbackMemberWorktree(groupId: string, memberId: string, body: { checkpointId: string; resetSession?: boolean }) {
    return mutate<WorktreeRollbackResult>(
      `/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/worktree/rollback`,
      body,
    );
  },
  worktreeSettings(signal?: AbortSignal) {
    return request<WorktreeSettings>('/api/settings/worktree', signal);
  },
  updateWorktreeSettings(body: { checkpointLimit: number }) {
    return mutate<WorktreeSettings>('/api/settings/worktree', body);
  },
  hostInstallations() { return request<Array<Pick<HostStatus, 'name' | 'installing' | 'installation'>>>('/api/hosts/installations'); },
  installHost(name: string) { return mutate<HostStatus>(`/api/hosts/${encodeURIComponent(name)}/install`, {}); },

  desktopApplications(signal?: AbortSignal) { return request<DesktopApplicationStatus[]>('/api/desktop/applications', signal); },
  desktopDetect() { return mutate<DesktopApplicationStatus[]>('/api/desktop/detect', {}); },
  desktopVerify(kind: string, confirmed: boolean) { return mutate<DesktopVerifyResult>('/api/desktop/verify', { kind, confirmed }); },
  desktopInstall(kind: string) { return mutate<DesktopInstallResult>('/api/desktop/install', { kind }); },
  desktopDisable(kind: string, reason?: string) { return mutate<DesktopApplicationStatus>('/api/desktop/disable', { kind, reason }); },
  desktopEnable(kind: string) { return mutate<DesktopApplicationStatus>('/api/desktop/enable', { kind }); },
  desktopRemove(kind: string) { return mutate<DesktopApplicationStatus>('/api/desktop/remove', { kind }); },
  chooseDirectory(signal?: AbortSignal) {
    return globalThis.agentTeam?.chooseDirectory?.()
      ?? mutate<{ path: string | null }>('/api/local/directory-picker', {}, signal);
  },
  teamDirectives(groupId: string, signal?: AbortSignal) {
    return request<TeamDirectiveReceipt[]>(`/api/teams/${encodeURIComponent(groupId)}/directives`, signal);
  },
  sendTeamDirective(groupId: string, body: { text: string; operationId: string; controllerId: string; mode?: DispatchSendMode }) {
    return mutate<TeamDirectiveReceipt>(`/api/teams/${encodeURIComponent(groupId)}/directives`, body);
  },
  teamPendingDirective(groupId: string, signal?: AbortSignal) {
    return request<{ pending: PendingDirective | null }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive`, signal);
  },
  holdTeamPendingDirective(groupId: string, body: { messageId?: string } = {}) {
    return mutate<{ pending: PendingDirective | null }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive/hold`, body);
  },
  releaseTeamPendingDirectiveHold(groupId: string, body: { messageId?: string } = {}) {
    return mutateWith<{ pending: PendingDirective | null }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive/hold`, 'DELETE', body);
  },
  editTeamPendingDirective(groupId: string, body: { text: string; messageId?: string }) {
    return mutateWith<{ pending: PendingDirective | null; message: MessageRow }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive`, 'PATCH', body);
  },
  withdrawTeamPendingDirective(groupId: string, body: { messageId?: string } = {}) {
    return mutateWith<{ withdrawn: boolean; messageId: string }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive`, 'DELETE', body);
  },
  interruptTeamPendingDirective(groupId: string, body: { messageId?: string } = {}) {
    return mutate<{ interrupted: boolean; messageId: string; stopped: number }>(`/api/teams/${encodeURIComponent(groupId)}/pending-directive/interrupt`, body);
  },
  teamPendingQueue(groupId: string, signal?: AbortSignal) {
    return request<PendingQueueResponse>(`/api/teams/${encodeURIComponent(groupId)}/pending-queue`, signal);
  },
  resolveToolApproval(id: string, decision: ToolApprovalDecision) {
    return mutate<{ approval: ToolApprovalQueueItem }>(`/api/tool-approvals/${encodeURIComponent(id)}/resolve`, { decision });
  },
  updateGroupApprovalMode(groupId: string, approvalMode: 'auto' | 'ask') {
    return mutateWith<Group>(`/api/teams/${encodeURIComponent(groupId)}/approval-mode`, 'PATCH', { approvalMode });
  },
  stopTeam(groupId: string, memberId?: string) {
    return mutate<{ groupId: string; memberId: string | null; stopped: number }>(
      `/api/teams/${encodeURIComponent(groupId)}/stop`,
      memberId ? { memberId } : {},
    );
  },
  collaboration(group: string, signal?: AbortSignal) {
    return request<GroupCommunicationSummary>(query('/api/collaboration', { group }), signal);
  },
  charter(group: string, signal?: AbortSignal) {
    return request<string | null>(query('/api/charter', { group }), signal);
  },
  overview(signal?: AbortSignal) {
    return request<Overview>('/api/overview', signal);
  },
  snapshot(signal?: AbortSignal, group?: string) {
    return request<Snapshot>(query('/api/snapshot', { group, scoped: 1 }), signal);
  },
  modelCatalog(refresh = false, signal?: AbortSignal, host?: string) {
    return request<ModelCatalogResponse>(query('/api/model-catalog', { refresh: refresh ? 1 : undefined, host }), signal);
  },
  updateModelPolicy(mode: ModelPolicy['mode'], rules: string, presetId?: string | null) {
    return mutate<ModelPolicy>('/api/model-policy', { mode, rules, ...(presetId ? { presetId } : {}) });
  },
  modelPolicyPresets(signal?: AbortSignal) {
    return request<ModelPolicyPreset[]>('/api/model-policy/presets', signal);
  },
  createModelPolicyPreset(body: { name: string; mode: ModelPolicy['mode']; rules: string }) {
    return mutate<ModelPolicyPreset>('/api/model-policy/presets', body);
  },
  renameModelPolicyPreset(id: string, name: string) {
    return mutate<ModelPolicyPreset>(`/api/model-policy/presets/${encodeURIComponent(id)}/rename`, { name });
  },
  saveModelPolicyPreset(id: string, body: { mode: ModelPolicy['mode']; rules: string }) {
    return mutate<ModelPolicyPreset>(`/api/model-policy/presets/${encodeURIComponent(id)}/save`, body);
  },
  deleteModelPolicyPreset(id: string) {
    return mutate<{ deleted: string }>(`/api/model-policy/presets/${encodeURIComponent(id)}/delete`, {});
  },
  themePacks(signal?: AbortSignal) {
    return request<ThemePackRecord[]>('/api/theme-packs', signal).then(rows =>
      rows
        .map(parseThemePackRecord)
        .filter((pack): pack is UserThemePack => pack !== null),
    );
  },
  createThemePack(body: { name: string; light: string; dark: string }) {
    return mutate<ThemePackRecord>('/api/theme-packs', body);
  },
  deleteThemePack(id: string) {
    return mutate<{ deleted: string }>(`/api/theme-packs/${encodeURIComponent(id)}/delete`, {});
  },
  attachmentSettings(signal?: AbortSignal) {
    return request<AttachmentSettings>('/api/settings/attachments', signal);
  },
  updateAttachmentSettings(body: { maxFileBytes: number; maxFilesPerMessage: number; maxImagePixels: number }) {
    return mutate<AttachmentSettings>('/api/settings/attachments', body);
  },
  dispatchSettings(signal?: AbortSignal) {
    return request<DispatchSettings>('/api/settings/dispatch', signal);
  },
  updateDispatchSettings(body: { defaultSendMode: DispatchSendMode }) {
    return mutateWith<DispatchSettings>('/api/settings/dispatch', 'PUT', body);
  },
  // 附件路由返回稳定 {code,error};这里安全解析,前端只展示 error 文本。
  attachmentUrl(id: string) {
    return `/api/panel-agent/attachments/${encodeURIComponent(id)}`;
  },
  async uploadAttachment(file: File, signal?: AbortSignal): Promise<UploadedAttachment> {
    const response = await fetch('/api/panel-agent/attachments', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Agent-Team-Filename': encodeURIComponent(file.name),
      },
      body: file,
      signal,
    });
    if (!response.ok) await throwAttachmentError(response);
    return (await response.json()) as UploadedAttachment;
  },
  async discardAttachment(id: string): Promise<void> {
    const response = await fetch(this.attachmentUrl(id), { method: 'DELETE', credentials: 'same-origin' });
    if (!response.ok) await throwAttachmentError(response);
  },
  panelAgent(signal?: AbortSignal, summary = false) {
    return request<PanelAgentState>(query('/api/panel-agent', { summary: summary ? 1 : undefined, current: 1 }), signal);
  },
  panelRecords(history: boolean, before?: number, signal?: AbortSignal) { return request<PanelMessagePage>(query('/api/panel-agent/records', { history: history ? 1 : undefined, before }), signal); },
  createPanelAgent(body: {
    name: string;
    host: string;
    model_provider?: string | null;
    model: string;
    reasoning_effort?: string | null;
    workspace?: string | null;
    access?: PanelAccess;
    approvalMode?: 'auto' | 'ask';
  }) {
    return mutate<PanelAgentState>('/api/panel-agent', body);
  },
  updatePanelAgent(body: {
    name?: string;
    host?: string;
    model_provider?: string | null;
    model?: string;
    reasoning_effort?: string | null;
    workspace?: string | null;
    access?: PanelAccess;
    approvalMode?: 'auto' | 'ask';
  }) {
    return mutate<PanelAgentState>('/api/panel-agent/update', body);
  },
  panelMessage(text: string, activeTeamId?: string | null, options: { clientMessageId?: string; attachmentIds?: string[] } = {}) {
    return mutate<{ reply: unknown; result: unknown; activeTeamId?: string | null; message?: unknown }>('/api/panel-agent/messages', {
      text,
      activeTeamId: activeTeamId ?? null,
      async: true,
      ...(options.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
      ...(options.attachmentIds?.length ? { attachmentIds: options.attachmentIds } : {}),
    });
  },
  stopPanel() {
    return mutate<{ stopped: string[] }>('/api/panel-agent/stop', {});
  },
  panelPendingDirective(signal?: AbortSignal) {
    return request<{ pending: PendingDirective | null }>('/api/panel-agent/pending-directive', signal);
  },
  holdPanelPendingDirective(body: { messageId?: string } = {}) {
    return mutate<{ pending: PendingDirective | null }>('/api/panel-agent/pending-directive/hold', body);
  },
  releasePanelPendingDirectiveHold(body: { messageId?: string } = {}) {
    return mutateWith<{ pending: PendingDirective | null }>('/api/panel-agent/pending-directive/hold', 'DELETE', body);
  },
  editPanelPendingDirective(body: { text: string; messageId?: string }) {
    return mutateWith<{ pending: PendingDirective | null; message: PanelMessage }>('/api/panel-agent/pending-directive', 'PATCH', body);
  },
  withdrawPanelPendingDirective(body: { messageId?: string } = {}) {
    return mutateWith<{ withdrawn: boolean; messageId: string }>('/api/panel-agent/pending-directive', 'DELETE', body);
  },
  interruptPanelPendingDirective(body: { messageId?: string } = {}) {
    return mutate<{ interrupted: boolean; messageId: string; stopped: string[] }>('/api/panel-agent/pending-directive/interrupt', body);
  },
  panelPendingQueue(signal?: AbortSignal) {
    return request<PendingQueueResponse>('/api/panel-agent/pending-queue', signal);
  },
  resetPanelSession() {
    return mutate<{ reset: boolean; sessionId: string; previousSession: string | null }>('/api/panel-agent/reset-session', {});
  },
  summarizeWorkbench() {
    return mutate<{ summary: { id: string; text: string; created: string } | null }>('/api/workbench/summary', {});
  },
  resolvePanelRuntime(turnId: string, reason: string) {
    return mutate<{ turnId: string; state: string }>('/api/panel-agent/resolve-runtime', { turnId, reason });
  },
  archiveSnapshot(teamId: string, signal?: AbortSignal) {
    return request<ArchiveSnapshot | null>(`/api/teams/${encodeURIComponent(teamId)}/archive-snapshot`, signal);
  },
  summarizeArchive(teamId: string) {
    return mutate<ArchiveSnapshot>(`/api/teams/${encodeURIComponent(teamId)}/archive-snapshot`, {});
  },
  deleteTeam(teamId: string) {
    return mutate<{
      deleted: string;
      cleanupWarnings?: string[];
      retainedWorktrees?: Array<{ memberId: string; memberName: string; path: string | null; branch: string | null; reason: string }>;
    }>(`/api/teams/${encodeURIComponent(teamId)}/delete`, {});
  },
  archiveTeam(teamId: string) {
    return mutate<Group>(`/api/teams/${encodeURIComponent(teamId)}/archive`, {});
  },
  restoreTeam(teamId: string) {
    return mutate<Group>(`/api/teams/${encodeURIComponent(teamId)}/restore`, {});
  },
  takeoverTeam(groupId: string, revision: number) {    return mutate('/api/teams/' + encodeURIComponent(groupId) + '/takeover', { revision });
  },
  handbackTeam(groupId: string, revision: number) {
    return mutate('/api/teams/' + encodeURIComponent(groupId) + '/handback', { revision });
  },
  interactions(group: string, signal?: AbortSignal) {
    return request<Interaction[]>(query('/api/interactions', { group }), signal);
  },
  updateMemberModel(groupId: string, memberId: string, body: { model_provider?: string | null; model?: string | null; reasoning_effort?: string | null }) {
    return mutate<Member>(`/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/model`, body);
  },
  /** 收敛成员策略上限 / 命令执行 / 浏览器授权;返回更新后的成员投影。 */
  updateMemberPolicy(groupId: string, memberId: string, body: MemberPolicyUpdate) {
    return mutate<{ member: Member }>(`/api/teams/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}/policy`, body);
  },
  panelInteractions(signal?: AbortSignal) {
    return request<Interaction[]>(query('/api/interactions', { panel: 1 }), signal);
  },
  answerInteraction(id: string, answer: InteractionAnswer | InteractionFlowSubmission) {
    return mutate<Interaction>('/api/interactions/' + encodeURIComponent(id) + '/answer', { answer });
  },
  messages(group: string, before: number | undefined, signal?: AbortSignal, endpoint?: string, after?: number) {
    return request<MessageRow[]>(query('/api/messages', { group, before, endpoint, after, latest: 1 }), signal);
  },
  history(endpoint: string, after = 0, signal?: AbortSignal) {
    return request<HistoryRow[]>(query('/api/history', { endpoint, after }), signal);
  },
  models(endpoint: string, after = 0, signal?: AbortSignal) {
    return request<ModelsPage>(query('/api/models', { endpoint, after }), signal);
  },
  messageTrace(message: string, signal?: AbortSignal, options: { segment?: boolean } = {}) {
    return request<MessageTrace>(
      query('/api/message-trace', options.segment ? { message, segment: '1' } : { message }),
      signal,
    );
  },
  turn(turn: string, after = 0, signal?: AbortSignal) {
    return request<TurnTrace>(query('/api/turn', { turn, after }), signal);
  },
  /** 回合摘要(最旧在前):轨迹页从第一回合正向翻页;事件体经 api.turn 懒加载。 */
  turns(endpoint: string, after?: string, signal?: AbortSignal, limit = 5) {
    return request<TurnSummariesResponse>(query('/api/turns', { endpoint, after, limit }), signal);
  },
  telemetryConversation(
    group: string,
    member: string,
    peer: string,
    options: { cursor?: string; limit?: number; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ) {
    return request<TelemetryConversationResponse>(
      query('/api/telemetry/conversation', {
        group,
        member,
        peer,
        cursor: options.cursor,
        limit: options.limit,
        from: options.from,
        to: options.to,
      }),
      signal,
    );
  },
  telemetryManagerConversation(
    group: string,
    member: string,
    options: { cursor?: string; limit?: number; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ) {
    return request<TelemetryManagerConversationResponse>(
      query('/api/telemetry/manager-conversation', {
        group,
        member,
        cursor: options.cursor,
        limit: options.limit,
        from: options.from,
        to: options.to,
      }),
      signal,
    );
  },
  telemetryCoordination(
    group: string,
    options: { cursor?: string; limit?: number; from?: string; to?: string } = {},
    signal?: AbortSignal,
  ) {
    return request<TelemetryCoordinationResponse>(
      query('/api/telemetry/coordination', {
        group,
        cursor: options.cursor,
        limit: options.limit,
        from: options.from,
        to: options.to,
      }),
      signal,
    );
  },
  telemetryMembers(
    group: string,
    options: { from?: string; to?: string } = {},
    signal?: AbortSignal,
  ) {
    return request<TelemetryMembersResponse>(
      query('/api/telemetry/members', {
        group,
        from: options.from,
        to: options.to,
      }),
      signal,
    );
  },
  notes(params: { state?: string; q?: string; cursor?: string; limit?: number; team?: string; tag?: string } = {}, signal?: AbortSignal) {
    return request<NotePage>(query('/api/notes', params), signal);
  },
  noteTags(signal?: AbortSignal) {
    return request<NoteTag[]>(query('/api/note-tags', {}), signal);
  },
  createNoteTag(body: { name: string; color?: string | null }) {
    return mutate<{ tag: NoteTag; created: boolean }>('/api/note-tags', body);
  },
  setNotePin(id: string, body: { pinned: boolean; revision: number }) {
    return mutate<Note>(`/api/notes/${encodeURIComponent(id)}/pin`, body);
  },
  note(id: string, signal?: AbortSignal) {
    return request<Note>(`/api/notes/${encodeURIComponent(id)}`, signal);
  },
  createNote(body: { id?: string; body: string; title?: string; todos?: Array<{ text: string; done?: boolean }>; due?: string | null; sourceTeamId?: string | null }) {
    return mutate<Note>('/api/notes', body);
  },
  updateNote(id: string, body: { revision: number; body?: string; title?: string; todos?: Array<{ text: string; done: boolean }>; tags?: string[]; due?: string | null; sourceTeamId?: string | null }) {
    return mutateWith<Note>(`/api/notes/${encodeURIComponent(id)}`, 'PATCH', body);
  },
  setNoteState(id: string, body: { state: 'active' | 'done' | 'archived' | 'restore'; revision: number }) {
    return mutate<Note>(`/api/notes/${encodeURIComponent(id)}/state`, body);
  },
  deleteNote(id: string) {
    return mutateWith<{ deleted: string }>(`/api/notes/${encodeURIComponent(id)}`, 'DELETE');
  },
  notePrompt(id: string, instruction = '') {
    return request<{ text: string }>(query(`/api/notes/${encodeURIComponent(id)}/prompt`, { instruction }));
  },
  /** 多选汇总提示词:所选笔记分节列出,处理协议只出现一次。 */
  notesPrompt(ids: string[], instruction = '') {
    return mutate<{ text: string }>('/api/notes/prompt', { ids, instruction });
  },
};
