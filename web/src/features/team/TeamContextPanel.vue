<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, type ComponentPublicInstance } from 'vue';
import { api } from '@/shared/api/client';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import {
  ArrowUpToLine,
  MoreHorizontal,
  PinOff,
  Wrench,
  X,
} from '@lucide/vue';
import CollapsibleRightSidebar from '@/app/layouts/CollapsibleRightSidebar.vue';
import PanelState from '@/components/panel/PanelState.vue';
import MemberModelDialog from '@/features/groups/MemberModelDialog.vue';
import CollaborationPanel from '@/features/groups/CollaborationPanel.vue';
import FilePreviewPane from '@/features/messages/FilePreviewPane.vue';
import TeamMembersPanel from './TeamMembersPanel.vue';
import RightPaneTabBar from './RightPaneTabBar.vue';
import RightPaneLauncher, { type RecentTeamFileRef } from './RightPaneLauncher.vue';
import TeamReviewTab from './TeamReviewTab.vue';
import { mountKey, type MountedPlugin } from '@/plugins';
import { useUiStore } from '@/stores/ui';
import {
  useRightPaneTabsStore,
  type RightPaneTab,
  type SingletonRightTabKind,
} from '@/stores/right-pane-tabs';
import { useToolOrder } from './use-tool-order';
import { contextTabs, type ContextPanel } from './types';
import { withGap, type SortItem } from '@/shared/sort-preview';
import { useSortable } from '@/shared/use-sortable';
import type {
  AgentTasksView,
  Member,
  PanelAgent,
  SessionEndpoint,
} from '@/shared/api/raw-types';

/**
 * 团队工作区右侧栏：浏览器式多标签页容器（概览 / 成员 / 评审 / 工具 / 文件 / 新标签页）。
 * 按团队独立记忆已打开标签；保留底部收起按钮，不在标签栏右上角增加冗余按钮。
 */
const props = defineProps<{
  groupId: string;
  panel: ContextPanel;
  visible: boolean;
  /** 当前右栏数据加载错误。 */
  contextError: Error | null;
  panelAgent: PanelAgent | null;
  tasksView: AgentTasksView;
  members: Member[];
  currentMembers: Member[];
  runningMemberIds: Set<string>;
  pausedMemberIds: Set<string>;
  actors: Array<{ id: string; name: string; host?: string }>;
  currentEndpoints: SessionEndpoint[];
  /** 群策略与群命令开关，透传给成员面板的调整权限弹窗与概览开关。 */
  groupPolicy?: string | null;
  groupAllowShell?: number | null;
  groupApprovalMode?: 'auto' | 'ask' | null;
  /** 近期聊天中出现过的文件引用，供「+ 新标签页」启动器快速打开。 */
  recentFileRefs?: RecentTeamFileRef[];
}>();

const emit = defineEmits<{
  'update:panel': [value: ContextPanel];
  'open-trace': [sessionId: string];
  'open-usage': [memberId: string];
  retry: [];
  close: [];
  'member-model-saved': [];
  'member-policy-saved': [member: Member];
}>();

const ui = useUiStore();
const tabsStore = useRightPaneTabsStore();
const {
  toolsPanelMounts,
  reorder,
  isPinned,
  togglePin,
  closeTool,
} = useToolOrder(() => props.groupId);

const groupTabState = computed(() => tabsStore.ensureGroup(props.groupId));
const openTabs = computed<RightPaneTab[]>(() => groupTabState.value.tabs);
const activeTabId = computed<string | null>(() => groupTabState.value.activeTabId);
const activeTab = computed<RightPaneTab | null>(
  () => openTabs.value.find((tab) => tab.id === activeTabId.value) ?? null,
);
const activeFileTabs = computed(() => openTabs.value.filter((tab) => tab.kind === 'file'));
const hasOverviewTab = computed(() => openTabs.value.some((tab) => tab.kind === 'overview'));
const hasMembersTab = computed(() => openTabs.value.some((tab) => tab.kind === 'members'));
const hasReviewTab = computed(() => openTabs.value.some((tab) => tab.kind === 'review'));
const hasToolsTab = computed(() => openTabs.value.some((tab) => tab.kind === 'tools'));

const collapsedActiveAction = computed<ContextPanel>(() => {
  const kind = activeTab.value?.kind;
  if (kind === 'members') return 'members';
  if (kind === 'review') return 'review';
  if (kind === 'tools') return 'tools';
  return 'collaboration';
});

function panelToTabKind(panel: ContextPanel): Exclude<SingletonRightTabKind, 'launcher'> {
  return panel === 'collaboration' ? 'overview' : panel;
}

function tabKindToPanel(kind: RightPaneTab['kind']): ContextPanel | null {
  if (kind === 'overview') return 'collaboration';
  if (kind === 'members') return 'members';
  if (kind === 'review') return 'review';
  if (kind === 'tools') return 'tools';
  return null;
}

const reviewInitialTarget = ref<string | null>(null);

// 仅作用于启动器显示「评审」是否可用与改动数提示；非 Git 仓库安全返回 isGitRepo: false。
const gitMeta = ref<{ isGitRepo: boolean; changedFilesCount: number }>({
  isGitRepo: false,
  changedFilesCount: 0,
});
let gitMetaSeq = 0;
async function refreshGitMeta(id: string) {
  const seq = ++gitMetaSeq;
  if (!id) {
    gitMeta.value = { isGitRepo: false, changedFilesCount: 0 };
    return;
  }
  try {
    const res = await api.gitReview(id, { target: 'workspace' });
    if (seq !== gitMetaSeq || props.groupId !== id) return;
    gitMeta.value = { isGitRepo: res.isGitRepo, changedFilesCount: res.files.length };
  } catch {
    if (seq !== gitMetaSeq || props.groupId !== id) return;
    gitMeta.value = { isGitRepo: false, changedFilesCount: 0 };
  }
}

type ToolEntry = { id: string; entry: MountedPlugin };
type ToolRow = SortItem<ToolEntry>;

const toolsRoot = ref<HTMLElement | null>(null);
const toolEntries = computed<ToolEntry[]>(() =>
  toolsPanelMounts.value.map((entry) => ({
    id: mountKey(entry.plugin.id, 'right-tools'),
    entry,
  })),
);
const sortable = useSortable({
  root: toolsRoot,
  ids: () => toolEntries.value.map((row) => row.id),
  canDrag: () => true,
  canTarget: () => true,
  axis: () => 'y',
  dragElementSelector: () => '[data-slot="disclosure-header"]',
  onReorder: (id, targetId, after) => reorder(id, targetId, after),
});
const toolRows = computed(() =>
  withGap(toolEntries.value, sortable.preview.value, sortable.draggingIds.value),
);

function setToolsRoot(element: Element | ComponentPublicInstance | null) {
  toolsRoot.value = element instanceof HTMLElement ? element : null;
}
function attachTool(row: ToolRow, element: Element | ComponentPublicInstance | null) {
  if (row.item) sortable.bindItem(row.item.id, element instanceof HTMLElement ? element : null);
}
function toolName(row: ToolRow): string {
  return row.item?.entry.plugin.name ?? '';
}
function toolPinned(row: ToolRow): boolean {
  return row.item ? isPinned(row.item.entry.plugin.id) : false;
}
function togglePinRow(row: ToolRow) {
  if (row.item) togglePin(row.item.entry.plugin.id);
}
function closeRow(row: ToolRow) {
  if (row.item) closeTool(row.item.entry.plugin.id, row.item.entry.plugin.name);
}
function toolComponent(row: ToolRow) {
  const mount = row.item?.entry.mount;
  return mount && mount.slot === 'right-tools' ? mount.component : null;
}
function bindGapRef(element: Element | ComponentPublicInstance | null) {
  sortable.bindGap(element instanceof HTMLElement ? element : null);
}

const toolOpenMap = ref<Record<string, boolean>>({});
function isToolOpen(key: string): boolean {
  return Boolean(toolOpenMap.value[key]);
}
function setToolOpen(key: string, open: boolean) {
  toolOpenMap.value = { ...toolOpenMap.value, [key]: open };
}

const openMenuId = ref<string | null>(null);
function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && openMenuId.value !== null) {
    openMenuId.value = null;
  }
}
watch(openMenuId, (id) => {
  if (typeof window === 'undefined') return;
  window.removeEventListener('keydown', onDocumentKeydown, true);
  if (id !== null) {
    window.addEventListener('keydown', onDocumentKeydown, true);
  }
});
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onDocumentKeydown, true);
  }
});

// 主控关系:当前谁持有写入席位、谁已只读。随团队切换刷新。
const controllers = ref<Array<{ binding_name: string | null; surface: string | null; active: number; updated: string }>>([]);
let controllersSeq = 0;
watch(() => props.groupId, async (id) => {
  const seq = ++controllersSeq;
  toolOpenMap.value = {};
  openMenuId.value = null;
  reviewInitialTarget.value = null;
  gitMeta.value = { isGitRepo: false, changedFilesCount: 0 };
  controllers.value = [];
  if (!id) return;
  tabsStore.ensureGroup(id);
  void refreshGitMeta(id);
  try {
    const rows = await api.getTeamControllers(id);
    if (seq === controllersSeq && props.groupId === id) controllers.value = rows;
  } catch {
    if (seq === controllersSeq && props.groupId === id) controllers.value = [];
  }
}, { immediate: true });

// 兼容 URL 深链（?panel=members / ?panel=review / ?panel=tools）：首次挂载与路由变化时同步聚焦。
watch(() => props.panel, (nextPanel, prevPanel) => {
  if (!props.groupId) return;
  if (prevPanel === undefined && nextPanel === 'collaboration') return;
  const currentKind = activeTab.value?.kind;
  const targetKind = panelToTabKind(nextPanel);
  if (prevPanel !== undefined && (currentKind === 'file' || currentKind === 'launcher')) return;
  if (currentKind !== targetKind) {
    tabsStore.openSingleton(props.groupId, targetKind);
  }
}, { immediate: true });

const modelDialogMember = ref<Member | null>(null);
const modelDialogOpen = ref(false);
function openMemberModelDialog(member: Member) {
  modelDialogMember.value = member;
  modelDialogOpen.value = true;
}
function onMemberPolicySaved(member: Member) {
  emit('member-policy-saved', member);
}

function onCollapsed(value: boolean) {
  ui.contextCollapsed = value;
  ui.persist();
}
function onCollapsedAction(value: string | number) {
  const tab = contextTabs.find((item) => item.value === value);
  if (!tab) return;
  tabsStore.openSingleton(props.groupId, panelToTabKind(tab.value));
  emit('update:panel', tab.value);
}
function onSelectTab(tabId: string) {
  tabsStore.setActive(props.groupId, tabId);
  const selected = openTabs.value.find((tab) => tab.id === tabId);
  const mapped = selected ? tabKindToPanel(selected.kind) : null;
  if (mapped && mapped !== props.panel) emit('update:panel', mapped);
}
function onCloseTab(tabId: string) {
  tabsStore.closeTab(props.groupId, tabId);
  const next = activeTab.value;
  const mapped = next ? tabKindToPanel(next.kind) : null;
  if (mapped && mapped !== props.panel) emit('update:panel', mapped);
}
function onNewTab() {
  tabsStore.openLauncher(props.groupId);
  void refreshGitMeta(props.groupId);
}
function onLauncherOpenSingleton(kind: Exclude<SingletonRightTabKind, 'launcher'>) {
  tabsStore.openSingleton(props.groupId, kind, { replaceLauncher: true });
  const mapped = tabKindToPanel(kind);
  if (mapped && mapped !== props.panel) emit('update:panel', mapped);
}
function onLauncherOpenFile(file: RecentTeamFileRef) {
  tabsStore.openFile(props.groupId, {
    filePath: file.path,
    sourceLabel: file.sourceLabel ?? null,
    replaceLauncher: true,
  });
}
function onReviewOpenFile(payload: { filePath: string; memberId: string | null; sourceLabel: string }) {
  tabsStore.openFile(props.groupId, payload);
}
</script>

<template>
  <CollapsibleRightSidebar
    :collapsed="ui.contextCollapsed"
    :collapsed-actions="contextTabs"
    :active-action="collapsedActiveAction"
    desktop-only-toggle
    flush-top
    top-toggle
    @update:collapsed="onCollapsed"
    @action="onCollapsedAction"
    :class="[
      'context-panel',
      ui.inspectorOpen && 'context-panel-open',
      ui.contextCollapsed && 'context-panel-collapsed',
    ]"
  >
    <div v-show="!ui.contextCollapsed" class="flex justify-end px-2 xl:hidden">
      <Button
        variant="ghost"
        size="icon-md"
        aria-label="关闭群信息"
        @click="emit('close')"
        ><span aria-hidden="true">×</span></Button
      >
    </div>

    <div v-if="controllers.length" class="border-b border-border px-3 py-2 text-xs">
      <p class="text-muted-foreground">主控</p>
      <ul class="mt-1 flex flex-col gap-0.5">
        <li v-for="row in controllers" :key="`${row.binding_name}-${row.updated}`" class="flex items-center gap-1.5">
          <span :class="row.active ? 'text-foreground' : 'text-muted-foreground'" class="truncate">{{ row.binding_name ?? '未知连接' }}</span>
          <span v-if="row.active" class="shrink-0 rounded-(--component-chip-radius) bg-primary/10 px-1 text-[length:var(--component-micro-font-size)] text-primary">当前</span>
          <span v-else class="shrink-0 text-[length:var(--component-micro-font-size)] text-muted-foreground">只读</span>
        </li>
      </ul>
    </div>

    <RightPaneTabBar
      v-if="!ui.contextCollapsed"
      :tabs="openTabs"
      :active-tab-id="activeTabId"
      show-collapse
      @select="onSelectTab"
      @close="onCloseTab"
      @new-tab="onNewTab"
      @collapse="onCollapsed(true)"
    />

    <div
      v-if="visible"
      :key="groupId"
      class="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div v-if="contextError" class="shrink-0 px-4 pt-3">
        <Alert variant="destructive">
          <AlertDescription class="flex items-center gap-2">
            <span class="flex-1">{{ contextError.message }}</span>
            <Button variant="outline" size="sm" @click="emit('retry')">重试</Button>
          </AlertDescription>
        </Alert>
      </div>

      <!-- 当无激活标签或激活项为「新标签页」时展示启动器 -->
      <RightPaneLauncher
        v-if="!activeTab || activeTab.kind === 'launcher'"
        :open-tabs="openTabs"
        :is-git-repo="gitMeta.isGitRepo"
        :changed-files-count="gitMeta.changedFilesCount"
        :tools-count="toolsPanelMounts.length"
        :recent-files="recentFileRefs ?? []"
        @open-singleton="onLauncherOpenSingleton"
        @open-file="onLauncherOpenFile"
      />

      <!-- 已打开的核心标签在团队内保活（v-show），切换标签不丢滚动与折叠态 -->
      <div
        v-if="hasOverviewTab"
        v-show="activeTab?.kind === 'overview'"
        role="tabpanel"
        aria-label="概览"
        class="context-scroll"
      >
        <CollaborationPanel
          :group-id="groupId"
          :view="tasksView"
          :members="members"
          :panel-agent="panelAgent"
          :actors="actors"
          :group-policy="groupPolicy ?? null"
          :group-approval-mode="groupApprovalMode ?? 'auto'"
        />
      </div>

      <div
        v-if="hasMembersTab"
        v-show="activeTab?.kind === 'members'"
        role="tabpanel"
        aria-label="成员"
        class="context-scroll"
      >
        <TeamMembersPanel
          :group-id="groupId"
          :members="currentMembers"
          :endpoints="currentEndpoints"
          :running-member-ids="runningMemberIds"
          :paused-member-ids="pausedMemberIds"
          :group-policy="groupPolicy ?? null"
          :group-allow-shell="groupAllowShell === 1"
          @edit-model="openMemberModelDialog"
          @open-usage="emit('open-usage', $event)"
          @open-trace="emit('open-trace', $event)"
          @member-policy-saved="onMemberPolicySaved"
        />
      </div>

      <div
        v-if="hasReviewTab"
        v-show="activeTab?.kind === 'review'"
        role="tabpanel"
        aria-label="评审"
        class="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <TeamReviewTab
          :group-id="groupId"
          :members="currentMembers"
          :running-member-ids="runningMemberIds"
          :initial-target="reviewInitialTarget"
          @open-file="onReviewOpenFile"
          @updated="refreshGitMeta(groupId)"
        />
      </div>

      <div
        v-if="hasToolsTab"
        v-show="activeTab?.kind === 'tools'"
        :ref="setToolsRoot"
        role="tabpanel"
        aria-label="工具"
        class="context-scroll flex min-w-0 flex-col gap-4"
      >
        <PanelState
          v-if="!toolsPanelMounts.length"
          :icon="Wrench"
          title="暂无工具"
        />
        <template v-for="row in toolRows" :key="row.key">
          <div
            v-if="row.item"
            :ref="el => attachTool(row, el)"
            class="tools-panel-section"
            :data-flip-key="row.hidden ? undefined : `tool:${row.item.id}`"
            :data-sort-hidden="row.hidden ? 'true' : undefined"
          >
            <Disclosure
              :open="isToolOpen(row.item.id)"
              persist-actions
              @update:open="setToolOpen(row.item.id, $event)"
            >
              <template #summary>
                <h3 class="min-w-0 flex-1 truncate text-sm font-semibold">{{ toolName(row) }}</h3>
              </template>
              <template #actions>
                <DropdownMenu
                  :open="openMenuId === row.item.id"
                  @update:open="openMenuId = $event ? row.item.id : (openMenuId === row.item.id ? null : openMenuId)"
                >
                  <DropdownMenuTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon-md"
                      :aria-label="`${toolName(row)} 的工具操作`"
                      title="工具操作"
                    >
                      <MoreHorizontal />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" @escape-key-down="openMenuId = null">
                    <DropdownMenuGroup>
                      <DropdownMenuItem @select="togglePinRow(row)">
                        <component
                          :is="toolPinned(row) ? PinOff : ArrowUpToLine"
                        />
                        {{ toolPinned(row) ? '取消置顶' : '置顶' }}
                      </DropdownMenuItem>
                      <DropdownMenuItem @select="closeRow(row)">
                        <X />
                        关闭
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </template>
              <div class="mt-3">
                <component
                  :is="toolComponent(row)"
                  :group-id="groupId"
                />
              </div>
            </Disclosure>
          </div>
          <div
            v-else
            :ref="bindGapRef"
            class="sort-gap"
            aria-hidden="true"
            :style="{ height: `${sortable.preview.value?.height ?? 0}px` }"
          />
        </template>
      </div>

      <!-- 多文件预览标签页：每个已打开文件独立保活，支持并存切换 -->
      <div
        v-for="fileTab in activeFileTabs"
        :key="fileTab.id"
        v-show="activeTab?.id === fileTab.id"
        role="tabpanel"
        :aria-label="fileTab.title"
        class="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <FilePreviewPane
          :group-id="groupId"
          :file-path="fileTab.filePath ?? ''"
          :member-id="fileTab.memberId ?? null"
        />
      </div>
    </div>
  </CollapsibleRightSidebar>

  <MemberModelDialog
    v-model:open="modelDialogOpen"
    :member="modelDialogMember"
    @saved="emit('member-model-saved')"
  />
</template>
