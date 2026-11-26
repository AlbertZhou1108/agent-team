<script setup lang="ts">
import { Disclosure } from '@/components/ui/disclosure';
import { computed, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { toast } from 'vue-sonner';
import { Undo2 } from '@lucide/vue';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { SectionBlock } from '@/components/panel';
import PanelState from '@/components/panel/PanelState.vue';
import TasksPanel from './TasksPanel.vue';
import { countTaskStates } from './task-panel-model';
import { api } from '@/shared/api/client';
import { useCharterQuery, useCollaborationQuery } from '@/features/queries';
import type { AgentTasksView, Member, PanelAgent } from '@/shared/api/raw-types';

const props = defineProps<{
  groupId: string;
  view?: AgentTasksView;
  members?: Member[];
  panelAgent?: PanelAgent | null;
  actors?: Array<{ id: string; name: string }>;
  groupPolicy?: string | null;
  groupApprovalMode?: 'auto' | 'ask' | null;
}>();
const queryClient = useQueryClient();
const summaryQuery = useCollaborationQuery(() => props.groupId || undefined);
const charterQuery = useCharterQuery(() => props.groupId || undefined);
const summary = computed(() => summaryQuery.data.value);
const charter = computed(() => charterQuery.data.value ?? null);
const emptyView: AgentTasksView = { currentPlan: null, historicalPlans: [], memberTasks: [], cancelledSteps: [] };
const counts = computed(() => countTaskStates(props.view));
const doingCount = computed(() => counts.value.doing);
// 收起态也要给完成留痕:没有进行中时显示已完成计数,展开可见灰显明细。
const finishedCount = computed(() => counts.value.finished);
const hasTasks = computed(() => Boolean(
  props.view?.currentPlan
  || props.view?.historicalPlans.length
  || props.view?.memberTasks.some(entry => entry.tasks.length),
));
const archived = computed(() =>
  summary.value ? !summary.value.communicationOpen : false,
);
const showCommunicationStatus = computed(() =>
  Boolean(summary.value && (archived.value || summary.value.runningCount > 0)),
);
const busy = ref(false);

async function refresh() {
  await Promise.all([
    // 控制权变化同时刷新导航、目录与当前团队资源。
    queryClient.invalidateQueries({ predicate: query => ['groups', 'directory', 'home-summary'].includes(String(query.queryKey[0])) }),
    queryClient.invalidateQueries({ queryKey: ['group', props.groupId] }),
    queryClient.invalidateQueries({ queryKey: ['collaboration', props.groupId] }),
    queryClient.invalidateQueries({ queryKey: ['charter', props.groupId] }),
  ]);
}

async function restoreTeam() {
  if (busy.value) return;
  busy.value = true;
  try {
    await api.restoreTeam(props.groupId);
    await refresh();
    toast.success('团队已恢复');
  } catch (error) {
    toast.error('恢复团队失败', { description: String(error) });
  } finally {
    busy.value = false;
  }
}

const approvalAsk = computed(
  () => props.groupPolicy !== 'communication' && props.groupApprovalMode === 'ask',
);

async function toggleApprovalMode(checked: boolean) {
  if (busy.value || archived.value || props.groupPolicy === 'communication') return;
  busy.value = true;
  try {
    await api.updateGroupApprovalMode(props.groupId, checked ? 'ask' : 'auto');
    await refresh();
    toast.success(checked ? '已开启高危操作需审批' : '已关闭高危操作需审批');
  } catch (error) {
    toast.error('更新审批设置失败', { description: error instanceof Error ? error.message : String(error) });
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div
    class="flex min-w-0 flex-col gap-6 p-1 text-sm leading-relaxed [overflow-wrap:anywhere]"
    data-testid="collaboration-panel"
  >
    <PanelState
      v-if="summaryQuery.isPending.value"
      loading
      title="正在读取团队概览"
    />
    <Alert v-else-if="summaryQuery.error.value" variant="destructive">
      <AlertDescription>
        读取失败：{{ summaryQuery.error.value.message }}
      </AlertDescription>
    </Alert>
    <template v-else-if="summary">
      <section v-if="showCommunicationStatus" class="flex flex-col gap-2" data-testid="communication-status">
        <h3 class="text-xs font-semibold tracking-wide text-muted-foreground">
          沟通状态
        </h3>
        <div class="flex flex-wrap items-center gap-2">
          <Badge :variant="archived ? 'outline' : 'secondary'">
            {{ archived ? '已归档' : '沟通开放' }}
          </Badge>
          <span v-if="summary.runningCount > 0" class="text-xs text-muted-foreground">
            {{ summary.runningCount }} 个运行中回合
          </span>
        </div>
        <p v-if="archived" class="text-xs text-muted-foreground">
          团队已归档，不再接收消息；恢复后可继续沟通。
        </p>
        <div v-if="archived" class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" :disabled="busy" @click="restoreTeam">
            <Undo2 data-icon="inline-start" />
            恢复团队
          </Button>
        </div>
      </section>

      <SectionBlock
        v-if="!hasTasks"
        :heading-level="3"
        layout="inline"
        size="sm"
        :container="false"
        title="任务面板"
        meta="暂无任务"
        data-testid="overview-tasks-empty"
      />
      <Disclosure v-else class="overview-tasks group" default-open>
        <template #summary>
          <h3 class="text-sm font-semibold text-foreground">
            任务面板
          </h3>
          <span class="ms-auto flex flex-wrap items-center gap-1.5">
            <Badge v-if="doingCount" variant="secondary">{{ doingCount }} 进行中</Badge>
            <Badge v-if="finishedCount" variant="outline">{{ finishedCount }} 已完成</Badge>
            <span v-if="!doingCount && !finishedCount" class="text-xs font-normal text-muted-foreground">
              暂无任务
            </span>
          </span>
        </template>
        <div class="mt-3">
          <TasksPanel
            :view="props.view ?? emptyView"
            :members="props.members ?? []"
            :panel-agent="props.panelAgent ?? null"
            :actors="props.actors ?? []"
          />
        </div>
      </Disclosure>

      <section v-if="summary.unknown.length" class="flex flex-col gap-2">
        <h3 class="text-xs font-semibold tracking-wide text-muted-foreground">
          待核实运行 · {{ summary.unknown.length }}
        </h3>
        <p class="text-xs text-muted-foreground">
          以下宿主运行状态未知，请在 CLI 中核实宿主进程是否已停止。
        </p>
        <div class="divide-y divide-border">
          <div
            v-for="runtime in summary.unknown"
            :key="runtime.turn_id"
            class="flex flex-col gap-1 py-2 first:pt-0 last:pb-0"
          >
            <p class="break-all font-mono text-xs">{{ runtime.turn_id }}</p>
            <p class="text-xs text-muted-foreground">{{ runtime.detail }}</p>
          </div>
        </div>
      </section>

      <section class="flex items-center justify-between gap-4">
        <label for="team-overview-approval-toggle" class="text-sm font-medium text-foreground">
          高危操作需审批
        </label>
        <Switch
          id="team-overview-approval-toggle"
          data-testid="team-overview-approval-toggle"
          :model-value="approvalAsk"
          :disabled="busy || archived || groupPolicy === 'communication'"
          aria-label="高危操作需审批"
          @update:model-value="toggleApprovalMode(Boolean($event))"
        />
      </section>

      <SectionBlock
        v-if="!charter && !charterQuery.isPending.value"
        :heading-level="3"
        layout="inline"
        size="sm"
        :container="false"
        title="团队说明"
        meta="暂无说明"
        data-testid="overview-charter-empty"
      />
      <section v-else class="flex flex-col gap-2">
        <h3 class="text-sm font-semibold text-foreground">
          团队说明
        </h3>
        <p
          v-if="charterQuery.isPending.value"
          class="text-xs text-muted-foreground"
        >
          正在读取团队说明…
        </p>
        <p v-else class="whitespace-pre-wrap wrap-anywhere">{{ charter }}</p>
      </section>
    </template>
  </div>
</template>
