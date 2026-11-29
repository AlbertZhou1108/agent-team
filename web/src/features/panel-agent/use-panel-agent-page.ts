import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { toast } from 'vue-sonner';
import { useQuery, useQueryClient, type InfiniteData } from '@tanstack/vue-query';
import { notifyInteraction } from '@/features/messages/interaction-notification';
import { usePendingDirectiveEditor } from '@/features/messages/use-pending-directive-editor';
import { queryKeys } from '@/features/query-keys';
import {
  usePanelAgentQuery,
  usePanelInteractionsQuery,
  usePanelPendingDirectiveQuery,
  usePanelPendingQueueQuery,
} from '@/features/queries';
import { api } from '@/shared/api/client';
import { usePanelStream } from './panel-stream-store';
import { usePanelAgentStore } from '@/stores/panel-agent';
import { useUiStore } from '@/stores/ui';
import type {
  ModelCatalogResponse,
  PanelAgent,
  PanelAgentState,
  PanelMessagePage,
  PanelTeamView,
  ToolApprovalDecision,
} from '@/shared/api/raw-types';
import type { AvailableHost, PanelAgentForm } from './types';
/**
 * 私人助手页的视图状态 / 查询 / 动作（从 PanelAgentPanel.vue 纯搬迁）。
 *
 * 组件只保留模板与接线：本 composable 持有面板状态查询、配置表单与目录、
 * 附件与发送、接管/交还/清理通知/待核实运行等动作、统一 panel 流订阅，
 * 以及新互动卡通知 watch。对外仍由组件决定 props/emit/slot 与 aria 结构。
 */

export function usePanelAgentPage() {
  const router = useRouter();
  const route = useRoute();
  const panelState = usePanelAgentStore();
  const ui = useUiStore();
  const panelQuery = usePanelAgentQuery();
  const interactionsQuery = usePanelInteractionsQuery();
  const pendingDirectiveQuery = usePanelPendingDirectiveQuery();
  const pendingQueueQuery = usePanelPendingQueueQuery();
  const client = useQueryClient();
  const panel = computed(() => panelQuery.data.value ?? null);
  const pendingDirective = computed(() => pendingDirectiveQuery.data.value ?? panel.value?.pendingDirective ?? null);
  const pendingQueueItems = computed(() => pendingQueueQuery.data.value?.items ?? []);
  const approvalBusyId = ref<string | null>(null);
  const catalog = ref<ModelCatalogResponse | null>(null);
  // 模型目录变化很慢：同一会话里重复打开设置直接吃缓存，显式刷新才重新探测宿主。
  const catalogQuery = useQuery({
    queryKey: queryKeys.modelCatalog,
    queryFn: () => api.modelCatalog(false),
    staleTime: 60_000,
    enabled: false,
  });
  const catalogLoading = ref(false);
  const catalogError = ref('');
  const editing = ref(false);
  const saving = ref(false);
  const modelSaving = ref(false);
  const stopping = ref(false);
  const actionError = ref('');
  const panelStream = usePanelStream();
  const streamedReply = computed(() => panelStream.state.value.private);
  const confirmRequest = ref<{
    title: string;
    description: string;
    confirmText: string;
    destructive?: boolean;
    run: () => Promise<void>;
  } | null>(null);
  function askConfirm(request: NonNullable<typeof confirmRequest.value>) {
    confirmRequest.value = request;
  }
  function cancelConfirm() {
    confirmRequest.value = null;
  }
  async function runConfirm() {
    const request = confirmRequest.value;
    if (!request) return;
    confirmRequest.value = null;
    await request.run();
  }

  const draft = computed({ get: () => panelState.draft, set: (value) => panelState.setDraft(value) });
  const activeTeamId = computed({
    get: () => '',
    set: (value) => panelState.setActiveTeamId(value),
  });
  const privateSessionId = computed(() =>
    panel.value?.sessions.find((session) => session.context === 'private')?.id,
  );
  const privateRunningContext = computed(
    () =>
      panel.value?.running.find(
        (item) => item.endpoint === privateSessionId.value,
      )?.groupId ?? null,
  );
  const privateStreaming = computed(
    () =>
      streamedReply.value ??
      panel.value?.streaming?.find((stream) => stream.context === 'private') ??
      null,
  );

  function patchCachedPanelMessage(messageId: string, text: string) {
    client.setQueryData<PanelAgentState>(queryKeys.panelState, (state) =>
      state
        ? {
            ...state,
            conversation: state.conversation.map((row) => (row.id === messageId ? { ...row, text } : row)),
          }
        : state,
    );
    client.setQueriesData<InfiniteData<PanelMessagePage>>(
      { queryKey: ['panel-agent', 'records'] },
      (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                messages: page.messages.map((row) => (row.id === messageId ? { ...row, text } : row)),
              })),
            }
          : data,
    );
  }

  function removeCachedPanelMessage(messageId: string) {
    client.setQueryData<PanelAgentState>(queryKeys.panelState, (state) =>
      state
        ? {
            ...state,
            conversation: state.conversation.filter((row) => row.id !== messageId),
          }
        : state,
    );
    client.setQueriesData<InfiniteData<PanelMessagePage>>(
      { queryKey: ['panel-agent', 'records'] },
      (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                messages: page.messages.filter((row) => row.id !== messageId),
              })),
            }
          : data,
    );
  }

  // 面板流单例连接由 panel-stream-store 持有：本页只订阅统一 reducer 后的事件做刷新/清理。
  let releasePanelStream: () => void = () => {};
  let stopPanelStream: () => void = () => {};
  onMounted(() => {
    releasePanelStream = panelStream.retain();
    stopPanelStream = panelStream.subscribe((event) => {
      if (event.type === 'directive-update') {
        if (event.directive !== undefined) {
          client.setQueryData(queryKeys.panelPendingDirective, event.directive);
        } else {
          void pendingDirectiveQuery.refetch();
        }
        if (event.action === 'edited' && event.messageId && event.message?.text) {
          patchCachedPanelMessage(event.messageId, event.message.text);
        } else if (event.action === 'withdrawn' && event.messageId) {
          removeCachedPanelMessage(event.messageId);
        }
        void panelQuery.refetch();
        return;
      }
      if (event.type === 'pending-queue-update') {
        void pendingQueueQuery.refetch();
        void interactionsQuery.refetch();
        return;
      }
      if (event.stream?.context !== 'private') return;
      if (event.type === 'complete') {
        void Promise.all([panelQuery.refetch(), pendingDirectiveQuery.refetch(), pendingQueueQuery.refetch()])
          .finally(() => panelStream.clearPrivate());
      } else if (event.type === 'cancelled' || event.type === 'error') {
        void Promise.all([panelQuery.refetch(), pendingDirectiveQuery.refetch(), pendingQueueQuery.refetch()]);
      }
    });
  });
  onBeforeUnmount(() => {
    stopPanelStream();
    releasePanelStream();
  });

  const submitting = computed(
    () =>
      panelState.submitting ||
      panelState.attachments.some((item) => item.status === 'uploading'),
  );
  const privateRunning = computed(
    () =>
      Boolean(
        privateSessionId.value &&
          panel.value?.running.some(
            (item) => item.endpoint === privateSessionId.value,
          ),
      ),
  );
  const sending = computed(() => submitting.value);
  const contextRunning = computed(
    () => privateRunning.value && privateRunningContext.value === (activeTeamId.value || null),
  );
  // 运行卡计时锚点取自服务端记录的回合创建时间,刷新或重连不会归零。
  const runningSince = computed(
    () =>
      panel.value?.running.find(
        (item) => item.endpoint === privateSessionId.value,
      )?.created ?? null,
  );
  const conversationError = computed(
    () => actionError.value || panelState.sendError,
  );
  const form = ref<PanelAgentForm>({
    name: 'Panel Agent',
    host: '',
    model_provider: '',
    model: '',
    reasoning_effort: '',
    workspace: '',
    access: 'read-only',
    approvalMode: 'auto',
  });
  const availableHosts = computed<AvailableHost[]>(
    () =>
      catalog.value?.hosts
        .filter((host) => host.ok && host.catalog)
        .map((host) => ({
          host: host.host,
          catalog: host.catalog!,
          ...(host.capabilities ? { capabilities: host.capabilities } : {}),
        })) ?? [],
  );
  function formFromAgent(agent: PanelAgent): PanelAgentForm {
    return {
      name: agent.name,
      host: agent.host,
      model_provider: agent.model_provider ?? '',
      model: agent.model ?? '',
      reasoning_effort: agent.reasoning_effort ?? '',
      workspace: agent.workspace ?? '',
      access: agent.access ?? 'read-only',
      approvalMode: agent.approval_mode === 'ask' ? 'ask' : 'auto',
    };
  }
  function selectDefaultModel(host: AvailableHost) {
    const model =
      host.catalog.models.find((item) => item.id === host.catalog.defaultModel) ??
      host.catalog.models.find((item) => item.isDefault) ??
      host.catalog.models[0];
    const efforts = model?.reasoningEfforts.length
      ? model.reasoningEfforts
      : host.catalog.reasoningEfforts;
    form.value = {
      ...form.value,
      host: host.host,
      model_provider: model?.provider ?? '',
      model: model?.id ?? '',
      reasoning_effort: model?.defaultReasoningEffort ?? efforts[0]?.id ?? '',
    };
  }
  async function loadCatalog(force = false) {
    if (catalog.value && !force) return;
    catalogLoading.value = true;
    catalogError.value = '';
    try {
      // 设置页要支持切换供应商，必须加载全部宿主目录；按当前 agent 的 host 过滤会
      // 只剩一个宿主，导致供应商切换按钮因 hosts.length <= 1 被禁用。
      const cached = force ? null : catalogQuery.data.value;
      if (cached) {
        catalog.value = cached;
        // 命中缓存先渲染可读名称；超过 staleTime 时后台刷新，避免切页闪烁。
        if (catalogQuery.isStale.value) {
          void api.modelCatalog(false).then((hosts) => {
            catalog.value = hosts;
            client.setQueryData(queryKeys.modelCatalog, hosts);
          }).catch(() => {});
        }
      } else {
        catalog.value = await api.modelCatalog(force);
        client.setQueryData(queryKeys.modelCatalog, catalog.value);
      }
      if (!form.value.host && availableHosts.value[0]) {
        selectDefaultModel(availableHosts.value[0]);
      }
    } catch (error) {
      catalogError.value = error instanceof Error ? error.message : String(error);
    } finally {
      catalogLoading.value = false;
    }
  }
  function beginEdit() {
    const agent = panel.value?.agent;
    if (!agent) return;
    form.value = formFromAgent(agent);
    editing.value = true;
    loadCatalog();
  }
  function cancelEdit() {
    editing.value = false;
    actionError.value = '';
  }
  async function saveAgent() {
    if (
      saving.value ||
      catalogLoading.value ||
      !form.value.name.trim() ||
      !form.value.host ||
      !form.value.model
    )
      return;
    if (form.value.access !== 'read-only' && !form.value.workspace.trim()) {
      actionError.value =
        '选择“工作区写入”或“完全权限”时，必须填写私人工作区绝对路径。';
      return;
    }
    saving.value = true;
    const wasExisting = Boolean(panel.value?.agent);
    actionError.value = '';
    try {
      const body = {
        name: form.value.name.trim(),
        host: form.value.host,
        model_provider: form.value.model_provider || null,
        model: form.value.model,
        reasoning_effort: form.value.reasoning_effort,
        workspace: form.value.workspace.trim() || null,
        access: form.value.access,
        approvalMode: form.value.approvalMode ?? 'auto',
      };
      if (panel.value?.agent) await api.updatePanelAgent(body);
      else await api.createPanelAgent(body);
      editing.value = false;
      await panelQuery.refetch();
      toast.success(wasExisting ? 'Panel Agent 配置已更新' : 'Panel Agent 已创建');
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error);
    } finally {
      saving.value = false;
    }
  }
  async function updateAgentModel(next: PanelAgentForm) {
    const agent = panel.value?.agent;
    if (!agent || modelSaving.value) return;
    const previous = formFromAgent(agent);
    const nextApprovalMode = next.approvalMode ?? (agent.approval_mode === 'ask' ? 'ask' : 'auto');
    if (
      next.host === agent.host &&
      next.model === agent.model &&
      next.reasoning_effort === agent.reasoning_effort &&
      next.access === (agent.access ?? 'read-only') &&
      nextApprovalMode === (agent.approval_mode === 'ask' ? 'ask' : 'auto')
    )
      return;
    modelSaving.value = true;
    actionError.value = '';
    try {
      await api.updatePanelAgent({
        name: agent.name,
        host: next.host,
        model_provider: next.model_provider || null,
        model: next.model,
        reasoning_effort: next.reasoning_effort || null,
        workspace: agent.workspace,
        access: next.access,
        approvalMode: nextApprovalMode,
      });
      await panelQuery.refetch();
      toast.success('Panel Agent 配置已更新');
    } catch (error) {
      form.value = previous;
      actionError.value = error instanceof Error ? error.message : String(error);
    } finally {
      modelSaving.value = false;
    }
  }

  // 附件上传限额来自服务端设置;前端只做预检,服务端在提交时最终校验。
  const attachmentSettingsQuery = useQuery({
    queryKey: queryKeys.attachmentSettings,
    queryFn: ({ signal }) => api.attachmentSettings(signal),
  });
  async function onAttach(files: File[]) {
    const error = await panelState.addAttachmentFiles(files, attachmentSettingsQuery.data.value);
    if (error) toast.error(error);
  }
  async function onRemoveAttachment(localId: string) {
    await panelState.removeAttachment(localId);
  }
  async function sendMessage() {
    const text = panelState.draft.trim();
    // 附件-only 也是合法消息;上传中、失败或已存在待投递排队指令时不发送。
    if ((!text && !panelState.attachments.length) || submitting.value || pendingDirective.value || !panel.value?.agent) return;
    if (panelState.attachments.some((item) => item.status !== 'ready')) return;
    actionError.value = '';
    try {
      await panelState.sendMessage(text, null);
      await Promise.all([panelQuery.refetch(), pendingDirectiveQuery.refetch()]);
    } catch {
      /* The store keeps the error and restores the draft when needed. */
    }
  }
  async function stopTurn() {
    stopping.value = true;
    actionError.value = '';
    try {
      await api.stopPanel();
      await Promise.all([panelQuery.refetch(), pendingDirectiveQuery.refetch()]);
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error);
    } finally {
      stopping.value = false;
    }
  }

  const directiveEditor = usePendingDirectiveEditor(pendingDirective, {
    scopeKey: 'panel',
    hold: (messageId) => api.holdPanelPendingDirective({ messageId }),
    releaseHold: (messageId) => api.releasePanelPendingDirectiveHold({ messageId }),
    saveEdit: async (messageId, text) => {
      const result = await api.editPanelPendingDirective({ text, messageId });
      patchCachedPanelMessage(messageId, result.message?.text ?? text);
      return result;
    },
    withdraw: async (messageId) => {
      const result = await api.withdrawPanelPendingDirective({ messageId });
      removeCachedPanelMessage(messageId);
      return result;
    },
    interrupt: (messageId) => api.interruptPanelPendingDirective({ messageId }),
    onSettled: async () => {
      await Promise.all([pendingDirectiveQuery.refetch(), panelQuery.refetch()]);
    },
  });

  async function resolvePanelToolApproval(id: string, decision: ToolApprovalDecision) {
    if (approvalBusyId.value) return;
    approvalBusyId.value = id;
    try {
      await api.resolveToolApproval(id, decision);
      await Promise.all([pendingQueueQuery.refetch(), panelQuery.refetch()]);
    } catch (error) {
      toast.error('处理审批失败', { description: error instanceof Error ? error.message : String(error) });
    } finally {
      approvalBusyId.value = null;
    }
  }
  function takeover(team: PanelTeamView) {
    askConfirm({
      title: `让 Panel Agent 接管“${team.name}”？`,
      description: '原主 Agent 将暂停，Panel Agent 获得团队主控权。',
      confirmText: '接管',
      run: async () => {
        actionError.value = '';
        try {
          await api.takeoverTeam(team.id, team.controller.assignment?.revision ?? 0);
          await panelQuery.refetch();
          activeTeamId.value = team.id;
          toast.success(`Panel Agent 已接管 ${team.name}`);
        } catch (error) {
          actionError.value = error instanceof Error ? error.message : String(error);
        }
      },
    });
  }
  function handback(team: PanelTeamView) {
    askConfirm({
      title: `将“${team.name}”交还原主 Agent？`,
      description: 'Panel Agent 将回到观察状态。',
      confirmText: '交还',
      run: async () => {
        actionError.value = '';
        try {
          await api.handbackTeam(team.id, team.controller.assignment?.revision ?? 0);
          await panelQuery.refetch();
          toast.success(`已交还 ${team.name}`);
        } catch (error) {
          actionError.value = error instanceof Error ? error.message : String(error);
        }
      },
    });
  }
  const clearingNotifications = ref(false);
  /**
   * 清理团队来源通知:服务端只记录隐藏状态(panel:update),团队消息与投递台账
   * 都不删除,侧栏列表下一次读取就不再包含这些条目。
   */
  async function clearNotifications() {
    const ids = (panel.value?.notifications ?? []).map((row) => row.id);
    if (!ids.length || clearingNotifications.value) return;
    clearingNotifications.value = true;
    try {
      await api.dismissWorkbench(ids.map((id) => ({ category: 'panel:update' as const, id })));
      await panelQuery.refetch();
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error);
      toast.error('清理通知失败');
    } finally {
      clearingNotifications.value = false;
    }
  }
  function resetSession() {
    askConfirm({
      title: '开启新的宿主会话？',
      description:
        '将解除当前私人对话与旧宿主会话的绑定，下一条消息会使用当前模型开启全新会话；历史消息记录会保留。',
      confirmText: '新建会话',
      run: async () => {
        actionError.value = '';
        panelState.sendError = '';
        try {
          await api.resetPanelSession();
          await panelQuery.refetch();
          toast.success('已重置会话，下一条消息将开启新会话');
        } catch (error) {
          actionError.value = error instanceof Error ? error.message : String(error);
        }
      },
    });
  }

  function resolveRuntime(turnId: string) {
    askConfirm({
      title: '确认宿主进程已经实际停止？',
      description:
        '确认后，这个待核实运行将标记为已停止，团队可以继续调度。请先确认对应宿主进程已经实际停止。',
      confirmText: '确认已停止',
      run: async () => {
        actionError.value = '';
        try {
          await api.resolvePanelRuntime(turnId, '用户在面板中确认宿主进程已停止');
          await panelQuery.refetch();
          toast.success('运行状态已核实');
        } catch (error) {
          actionError.value = error instanceof Error ? error.message : String(error);
        }
      },
    });
  }

  // 新互动卡等待答复时提醒;点击跳到卡片所在视图,已在目标页则不跳转。
  const seenPendingInteractions = new Set<string>();
  let interactionsPrimed = false;
  watch(interactionsQuery.data, (rows) => {
    const pending = (rows ?? []).filter((item) => item.state === 'pending');
    if (!interactionsPrimed) {
      interactionsPrimed = true;
      for (const item of pending) seenPendingInteractions.add(item.id);
      return;
    }
    for (const item of pending) {
      if (seenPendingInteractions.has(item.id)) continue;
      seenPendingInteractions.add(item.id);
      // 协作发起(锚点是群消息)的卡在团队页;私聊发起(锚点是 panel 消息)的卡就在当前聊天。
      const coordinationOrigin = !item.panel_message_id && Boolean(item.group_id);
      const target = coordinationOrigin && item.group_id
        ? { name: 'group', params: { groupId: item.group_id }, query: { session: item.endpoint_id || undefined, interaction: item.id } }
        : { name: 'panel-agent', query: { team: item.group_id || undefined, interaction: item.id } };
      notifyInteraction(panel.value?.agent?.name ?? 'Panel Agent', item.payload.text, () => router.push(target));
    }
  });
  function openTeam(teamId: string) {
    router.push({ name: 'group', params: { groupId: teamId } });
  }
  watch(
    availableHosts,
    (hosts) => {
      if (!form.value.host && hosts[0]) selectDefaultModel(hosts[0]);
    },
    { immediate: true },
  );
  watch(
    () => panel.value?.agent,
    (agent) => {
      if (agent && !editing.value) form.value = formFromAgent(agent);
    },
    { immediate: true },
  );
  watch(() => route.query.team, (value) => {
    if (typeof value === 'string' && value) {
      router.replace({ name: 'group', params: { groupId: value }, query: { interaction: typeof route.query.interaction === 'string' ? route.query.interaction : undefined } });
    }
  }, { immediate: true });
  watch(
    [() => panelQuery.isPending.value, () => panel.value?.agent?.id],
    ([loading]) => {
      if (!loading && panel.value?.agent) {
        form.value = formFromAgent(panel.value.agent);
        void loadCatalog();
      }
    },
    { immediate: true },
  );

  return {
    panelQuery, panel, interactionsQuery, pendingDirective, pendingQueueItems, pendingQueueQuery,
    approvalBusyId, directiveEditor, panelState, ui, editing, form,
    availableHosts, catalogLoading, catalogError, actionError, saving,
    modelSaving, stopping, sending, privateRunning, contextRunning, runningSince,
    conversationError, privateStreaming, clearingNotifications, confirmRequest,
    draft, activeTeamId, onAttach, onRemoveAttachment, sendMessage, stopTurn,
    resolvePanelToolApproval,
    beginEdit, cancelEdit, saveAgent, updateAgentModel, loadCatalog, openTeam,
    takeover, handback, resolveRuntime, resetSession, clearNotifications, runConfirm, cancelConfirm,
  };
}
