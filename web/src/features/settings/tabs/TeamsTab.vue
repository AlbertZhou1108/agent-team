<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { Archive } from '@lucide/vue';
import { useQueryClient } from '@tanstack/vue-query';
import { toast } from 'vue-sonner';
import { api } from '@/shared/api/client';
import { invalidateWorkspaceResources } from '@/features/query-keys';
import type { Group } from '@/shared/api/raw-types';
import ArchiveSnapshotView from '../ArchiveSnapshotView.vue';
import { Disclosure } from '@/components/ui/disclosure';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Empty, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import ConfirmDialog from '@/components/panel/ConfirmDialog.vue';

const props = defineProps<{ archivedTeams: Group[] }>();
const emit = defineEmits<{ restoreTeam: [team: Group] }>();

const archivedOpen = ref(true);
const checkpointLimit = ref('30');
const checkpointMin = ref(5);
const checkpointMax = ref(200);
const checkpointBusy = ref(false);
const checkpointError = ref('');

async function loadWorktreeSettings() {
  try {
    const res = await api.worktreeSettings();
    checkpointLimit.value = String(res.checkpointLimit);
    checkpointMin.value = res.minCheckpointLimit;
    checkpointMax.value = res.maxCheckpointLimit;
  } catch {
    // 保留默认 30
  }
}

async function saveWorktreeSettings() {
  const parsed = Number(checkpointLimit.value);
  if (!Number.isInteger(parsed) || parsed < checkpointMin.value || parsed > checkpointMax.value) {
    checkpointError.value = `请输入 ${checkpointMin.value}–${checkpointMax.value} 之间的整数`;
    return;
  }
  checkpointBusy.value = true;
  checkpointError.value = '';
  try {
    const res = await api.updateWorktreeSettings({ checkpointLimit: parsed });
    checkpointLimit.value = String(res.checkpointLimit);
    toast.success(`Worktree 存档点保留上限已保存为 ${res.checkpointLimit}`);
  } catch (cause) {
    checkpointError.value = cause instanceof Error ? cause.message : '保存失败';
  } finally {
    checkpointBusy.value = false;
  }
}

onMounted(() => {
  void loadWorktreeSettings();
});
const snapshotTeam = ref<Group | null>(null);
const deletingTeam = ref<Group | null>(null);
const deletingTeamBusy = ref(false);
const deletingTeamError = ref('');
const queryClient = useQueryClient();
function requestDeleteTeam(team: Group) {
  deletingTeamError.value = '';
  deletingTeam.value = team;
}
function cancelDeleteTeam() {
  if (!deletingTeamBusy.value) deletingTeam.value = null;
}
async function confirmDeleteTeam() {
  const team = deletingTeam.value;
  if (!team || deletingTeamBusy.value) return;
  deletingTeamBusy.value = true;
  deletingTeamError.value = '';
  try {
    const result = await api.deleteTeam(team.id);
    deletingTeam.value = null;
    queryClient.removeQueries({ queryKey: ['archive-snapshot', team.id] });
    await invalidateWorkspaceResources(queryClient);
    if (result.cleanupWarnings?.length) toast.warning('团队已删除，部分会话缓存未能清理');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '删除团队失败';
    try { deletingTeamError.value = JSON.parse(message).error || message; }
    catch { deletingTeamError.value = message; }
  } finally {
    deletingTeamBusy.value = false;
  }
}
watch(() => props.archivedTeams, teams => {
  if (snapshotTeam.value && !teams?.some(team => team.id === snapshotTeam.value?.id)) snapshotTeam.value = null;
});

</script>

<template>

          <ArchiveSnapshotView v-if="snapshotTeam" :key="snapshotTeam.id" :team="snapshotTeam" @back="snapshotTeam = null" />
          <section v-else class="flex flex-col gap-6 pt-6">
            <div class="flex flex-col gap-3 border-b border-border pb-6" data-testid="worktree-checkpoint-settings">
              <div class="flex flex-col gap-1">
                <h3 class="text-sm font-semibold text-foreground">Worktree 存档点保留上限</h3>
                <p class="text-xs text-muted-foreground">
                  单成员最多保留的隐藏 Git 存档点数量。超出后自动淘汰最旧存档点与对应隐藏引用；清理 worktree 或删除团队时同步清除。
                </p>
              </div>
              <Alert v-if="checkpointError" variant="destructive">
                <AlertDescription>{{ checkpointError }}</AlertDescription>
              </Alert>
              <div class="flex flex-wrap items-center gap-3">
                <Input
                  v-model="checkpointLimit"
                  type="number"
                  size="sm"
                  :min="checkpointMin"
                  :max="checkpointMax"
                  class="w-24 tabular-nums"
                  aria-label="Worktree 存档点保留上限"
                  data-testid="worktree-checkpoint-limit-input"
                />
                <span class="text-xs text-muted-foreground">个 / 成员</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="checkpointBusy"
                  data-testid="worktree-checkpoint-limit-save"
                  @click="saveWorktreeSettings"
                >
                  {{ checkpointBusy ? '保存中…' : '保存' }}
                </Button>
              </div>
            </div>

            <Disclosure :heading-level="3" :open="!archivedTeams?.length || archivedOpen" :disabled="!archivedTeams?.length" @update:open="archivedOpen = $event">
<template #summary><span>归档团队</span><Badge>{{ archivedTeams?.length ?? 0 }}</Badge></template>
<template #description>归档团队不再接收消息；恢复后可继续沟通。</template>
            <Empty v-if="!archivedTeams?.length">
              <EmptyHeader><EmptyTitle>没有归档团队</EmptyTitle></EmptyHeader>
            </Empty>

            <div class="flex max-h-72 flex-col gap-2 overflow-y-auto overscroll-contain pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" role="region" aria-label="归档团队列表" tabindex="0">
              <div
                v-for="team in archivedTeams"
                :key="team.id"
                class="flex flex-wrap items-center gap-3 border p-3"
              >
                <span
                  class="grid size-8 shrink-0 place-items-center text-muted-foreground"
                >
                  <Archive />
                </span>
                <span class="min-w-0 flex-1">
                  <strong class="block truncate text-xs">{{
                    team.name
                  }}</strong>
                  <small
                    class="block truncate font-mono text-muted-foreground"
                    >{{ team.id }}</small
                  >
                </span>
                <Button variant="outline" size="sm" @click="snapshotTeam = team">查看快照</Button>
                <Button
                  variant="outline"
                  size="sm"
                  @click="emit('restoreTeam', team)"
                  >恢复</Button
                >
                <Button variant="destructive" size="sm" @click="requestDeleteTeam(team)">删除</Button>
              </div>
            </div>

</Disclosure>
          </section>
    <ConfirmDialog
      :open="deletingTeam !== null"
      :title="`永久删除「${deletingTeam?.name ?? ''}」？`"
      description="团队记录、消息和归档快照将被永久删除，删除后无法恢复。项目工作目录及文件、宿主历史和 Panel Agent 私人聊天会保留。"
      confirm-text="永久删除"
      destructive
      :busy="deletingTeamBusy"
      :error="deletingTeamError"
      @confirm="confirmDeleteTeam"
      @cancel="cancelDeleteTeam"
    />
</template>
