<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ExternalLink, GitBranch, GitMerge, History, RefreshCw, RotateCcw } from '@lucide/vue';
import { toast } from 'vue-sonner';
import { api } from '@/shared/api/client';
import type {
  GitReviewFileDiffResponse,
  GitReviewFileEntry,
  GitReviewResponse,
  Member,
  MemberWorktreeStatus,
  WorktreeCheckpoint,
} from '@/shared/api/raw-types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import PanelState from '@/components/panel/PanelState.vue';
import UnifiedDiffViewer from './UnifiedDiffViewer.vue';

const props = defineProps<{
  groupId: string;
  members: Member[];
  runningMemberIds: Set<string>;
  initialTarget?: string | null;
}>();

const emit = defineEmits<{
  'open-file': [payload: { filePath: string; memberId: string | null; sourceLabel: string }];
  updated: [];
}>();

const worktreeMembers = computed(() =>
  props.members.filter((member) => member.workspace_mode === 'worktree'),
);

const selectedTarget = ref<string>('workspace');
const reviewLoading = ref(false);
const reviewError = ref('');
const reviewData = ref<GitReviewResponse | null>(null);
const worktreeStatuses = ref<MemberWorktreeStatus[]>([]);
const checkpoints = ref<WorktreeCheckpoint[]>([]);
const selectedCheckpointId = ref<string>('');
const selectedFilePath = ref<string>('');

const fileDiffLoading = ref(false);
const fileDiffError = ref('');
const fileDiffData = ref<GitReviewFileDiffResponse | null>(null);

const rollbackOpen = ref(false);
const rollbackResetSession = ref(false);
const actionBusy = ref(false);
const actionError = ref('');
let reviewSeq = 0;
let fileDiffSeq = 0;

const activeMember = computed<Member | null>(() => {
  if (!selectedTarget.value.startsWith('member:')) return null;
  const memberId = selectedTarget.value.slice('member:'.length);
  return worktreeMembers.value.find((member) => member.id === memberId) ?? null;
});

const activeWorktreeStatus = computed<MemberWorktreeStatus | null>(() => {
  const member = activeMember.value;
  if (!member) return null;
  return worktreeStatuses.value.find((row) => row.memberId === member.id) ?? null;
});

const activeMemberRunning = computed(() =>
  Boolean(activeMember.value && props.runningMemberIds.has(activeMember.value.id)),
);

const selectedCheckpoint = computed<WorktreeCheckpoint | null>(() =>
  checkpoints.value.find((cp) => cp.id === selectedCheckpointId.value) ?? checkpoints.value[0] ?? null,
);

function formatCheckpointTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function checkpointLabel(cp: WorktreeCheckpoint): string {
  const time = formatCheckpointTime(cp.created);
  return `${cp.summary || cp.kind} · ${time}`;
}

function statusLetter(status: GitReviewFileEntry['status']): string {
  if (status === 'added') return 'A';
  if (status === 'deleted') return 'D';
  if (status === 'renamed') return 'R';
  if (status === 'untracked') return '?';
  return 'M';
}

function pickDefaultTarget() {
  if (props.initialTarget) {
    selectedTarget.value = props.initialTarget;
    return;
  }
  const firstWorktree = worktreeMembers.value[0];
  selectedTarget.value = firstWorktree ? `member:${firstWorktree.id}` : 'workspace';
}

async function loadReview() {
  if (!props.groupId) return;
  const seq = ++reviewSeq;
  const targetAtStart = selectedTarget.value;
  const memberAtStart = activeMember.value;
  reviewLoading.value = true;
  reviewError.value = '';
  actionError.value = '';
  checkpoints.value = [];
  selectedCheckpointId.value = '';
  fileDiffData.value = null;
  fileDiffError.value = '';
  try {
    const [review, wtList] = await Promise.all([
      api.gitReview(props.groupId, { target: targetAtStart }),
      api.teamWorktrees(props.groupId).catch(() => []),
    ]);
    if (seq !== reviewSeq) return;
    reviewData.value = review;
    worktreeStatuses.value = wtList;
    if (memberAtStart) {
      const cpList = await api.memberWorktreeCheckpoints(props.groupId, memberAtStart.id).catch(() => []);
      if (seq !== reviewSeq) return;
      checkpoints.value = cpList;
      selectedCheckpointId.value = cpList[0]?.id ?? '';
    }
    const files = review.files;
    if (!files.some((item) => item.path === selectedFilePath.value)) {
      selectedFilePath.value = files[0]?.path ?? '';
    }
    if (selectedFilePath.value) {
      await loadFileDiff(selectedFilePath.value);
    }
  } catch (cause) {
    if (seq !== reviewSeq) return;
    reviewData.value = null;
    reviewError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (seq === reviewSeq) reviewLoading.value = false;
  }
}

async function loadFileDiff(filePath: string) {
  const seq = ++fileDiffSeq;
  const targetAtStart = selectedTarget.value;
  if (!props.groupId || !filePath) {
    fileDiffData.value = null;
    return;
  }
  fileDiffLoading.value = true;
  fileDiffError.value = '';
  try {
    const diff = await api.gitReviewFile(props.groupId, {
      target: targetAtStart,
      path: filePath,
    });
    if (seq !== fileDiffSeq || selectedTarget.value !== targetAtStart) return;
    fileDiffData.value = diff;
  } catch (cause) {
    if (seq !== fileDiffSeq || selectedTarget.value !== targetAtStart) return;
    fileDiffError.value = cause instanceof Error ? cause.message : String(cause);
    fileDiffData.value = null;
  } finally {
    if (seq === fileDiffSeq) fileDiffLoading.value = false;
  }
}

function selectFile(filePath: string) {
  selectedFilePath.value = filePath;
  void loadFileDiff(filePath);
}

function openFileInTab(filePath: string) {
  const member = activeMember.value;
  emit('open-file', {
    filePath,
    memberId: member?.id ?? null,
    sourceLabel: member ? `worktree · ${member.name}` : '主工作区',
  });
}

function openRollbackDialog() {
  if (!selectedCheckpoint.value || activeMemberRunning.value) return;
  rollbackResetSession.value = false;
  actionError.value = '';
  rollbackOpen.value = true;
}

async function confirmRollback() {
  const member = activeMember.value;
  const cp = selectedCheckpoint.value;
  if (!member || !cp || actionBusy.value) return;
  actionBusy.value = true;
  actionError.value = '';
  try {
    await api.rollbackMemberWorktree(props.groupId, member.id, {
      checkpointId: cp.id,
      resetSession: rollbackResetSession.value,
    });
    rollbackOpen.value = false;
    toast.success(`已将 ${member.name} 的 worktree 回滚至 ${cp.summary || cp.kind}`);
    emit('updated');
    await loadReview();
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    actionBusy.value = false;
  }
}

async function mergeBranch() {
  const member = activeMember.value;
  if (!member || actionBusy.value || activeMemberRunning.value) return;
  actionBusy.value = true;
  actionError.value = '';
  try {
    const res = await api.mergeMemberWorktree(props.groupId, member.id);
    if (res.alreadyUpToDate) {
      toast.info(`${res.branch} 没有领先主工作区的新提交`);
    } else {
      toast.success(`已合入 ${res.branch}（提交 ${res.commit ?? ''}）`);
    }
    emit('updated');
    await loadReview();
  } catch (cause) {
    actionError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    actionBusy.value = false;
  }
}

watch(
  () => [props.groupId, props.initialTarget] as const,
  () => {
    const prevTarget = selectedTarget.value;
    pickDefaultTarget();
    selectedFilePath.value = '';
    // 若 selectedTarget 变化，下面的 selectedTarget watch 会触发唯一一次 loadReview；未变化时这里主动加载。
    if (selectedTarget.value === prevTarget) {
      void loadReview();
    }
  },
  { immediate: true },
);

watch(selectedTarget, () => {
  selectedFilePath.value = '';
  void loadReview();
});

watch(worktreeMembers, (list) => {
  if (selectedTarget.value.startsWith('member:')) {
    const id = selectedTarget.value.slice('member:'.length);
    if (!list.some((member) => member.id === id)) {
      selectedTarget.value = 'workspace';
    }
  }
});
</script>

<template>
  <div class="review-pane-container flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="team-review-tab">
    <!-- 顶部控制带：目标切换、状态徽标与操作 -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        <Select v-model="selectedTarget">
          <SelectTrigger size="xs" class="w-48 max-w-full" aria-label="选择审阅目标" data-testid="review-target-select">
            <SelectValue placeholder="选择工作区" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="member in worktreeMembers"
              :key="member.id"
              :value="`member:${member.id}`"
            >
              {{ member.name }} · {{ member.worktree_branch ?? 'worktree' }}
            </SelectItem>
            <SelectItem value="workspace">共享主工作区</SelectItem>
          </SelectContent>
        </Select>

        <Badge v-if="!activeMember" variant="outline" size="xs">只读</Badge>
        <template v-else-if="activeWorktreeStatus">
          <Badge v-if="activeWorktreeStatus.aheadCount > 0" variant="secondary" size="xs">
            未合入 {{ activeWorktreeStatus.aheadCount }} 提交
          </Badge>
          <Badge
            v-if="activeWorktreeStatus.dirtyCount + activeWorktreeStatus.untrackedCount > 0"
            variant="warning"
            size="xs"
          >
            未提交 {{ activeWorktreeStatus.dirtyCount + activeWorktreeStatus.untrackedCount }} 项
          </Badge>
        </template>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <template v-if="activeMember && reviewData?.isGitRepo">
          <Select
            v-if="checkpoints.length"
            v-model="selectedCheckpointId"
          >
            <SelectTrigger size="xs" class="w-44" aria-label="选择存档点" data-testid="review-checkpoint-select">
              <History class="size-3 shrink-0 text-muted-foreground" />
              <SelectValue placeholder="存档点" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="cp in checkpoints"
                :key="cp.id"
                :value="cp.id"
              >
                {{ checkpointLabel(cp) }}
              </SelectItem>
            </SelectContent>
          </Select>
          <Button
            type="button"
            variant="outline"
            size="xs"
            :disabled="!selectedCheckpoint || activeMemberRunning || actionBusy"
            data-testid="review-rollback-btn"
            @click="openRollbackDialog"
          >
            <RotateCcw class="size-3" />
            回滚
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            :disabled="activeMemberRunning || actionBusy"
            data-testid="review-merge-btn"
            @click="mergeBranch"
          >
            <GitMerge class="size-3" />
            合入主工作区
          </Button>
        </template>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="刷新变更"
          title="刷新变更"
          :disabled="reviewLoading"
          @click="loadReview"
        >
          <RefreshCw :class="['size-3.5', reviewLoading && 'animate-spin']" />
        </Button>
      </div>
    </div>

    <div v-if="reviewError || actionError" class="shrink-0 px-3 pt-2">
      <Alert variant="destructive">
        <AlertDescription>{{ reviewError || actionError }}</AlertDescription>
      </Alert>
    </div>

    <PanelState v-if="reviewLoading && !reviewData" loading title="正在读取变更" />

    <PanelState
      v-else-if="reviewData && !reviewData.isGitRepo"
      :icon="GitBranch"
      title="当前工作区不是 Git 仓库"
      description="代码 Diff 审阅与 Worktree 存档点仅对 Git 仓库工作区开放。"
      data-testid="review-non-git-state"
    />

    <PanelState
      v-else-if="reviewData && !reviewData.files.length"
      :icon="GitBranch"
      title="当前工作区干净"
      description="暂无未合入或未提交的文件改动。"
    />

    <!-- 容器响应式（review-pane 560px 断点）：窄态仅展示变更文件列表，跨断点向左/向右平滑过渡为双栏 Diff -->
    <div v-else-if="reviewData" class="review-split min-h-0 flex-1 overflow-hidden">
      <div
        class="review-file-list flex min-h-0 flex-col overflow-hidden"
        data-testid="review-file-list"
      >
        <div class="flex shrink-0 items-center justify-between border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span>变更文件</span>
          <span class="tabular-nums">{{ reviewData.files.length }}</span>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto divide-y divide-border/50">
          <button
            v-for="file in reviewData.files"
            :key="file.path"
            type="button"
            :class="[
              'flex h-8 w-full items-center justify-between gap-2 border-l-2 px-2.5 text-left transition-colors duration-(--component-feedback-duration) hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
              selectedFilePath === file.path
                ? 'border-l-(--component-nav-marker-color) bg-secondary text-foreground'
                : 'border-l-transparent text-muted-foreground',
            ]"
            @click="selectFile(file.path)"
          >
            <span class="min-w-0 flex-1 truncate font-mono text-xs" :title="file.path">{{ file.path }}</span>
            <span class="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
              <span class="text-muted-foreground">{{ statusLetter(file.status) }}</span>
              <span v-if="file.additions > 0" class="text-success">+{{ file.additions }}</span>
              <span v-if="file.deletions > 0" class="text-destructive">-{{ file.deletions }}</span>
            </span>
          </button>
        </div>
        <!-- 窄态不渲染具体 Diff 行，仅保留极简引导与打开文件入口；跨 560px 时平滑折叠 -->
        <div class="review-narrow-hint-wrap">
          <div class="review-narrow-hint-inner">
            <div class="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
              <span>拖宽右栏查看具体代码改动</span>
              <Button
                v-if="selectedFilePath"
                type="button"
                variant="ghost"
                size="xs"
                @click="openFileInTab(selectedFilePath)"
              >
                <ExternalLink class="size-3" />
                打开文件
              </Button>
            </div>
          </div>
        </div>
      </div>

      <!-- 宽态（>= 560px）右侧 Unified Diff 源码区 -->
      <div class="review-diff-slot">
        <div class="review-diff-inner">
          <div class="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3">
            <span class="min-w-0 truncate font-mono text-xs text-foreground" :title="selectedFilePath">
              {{ selectedFilePath }}
            </span>
            <Button
              v-if="selectedFilePath"
              type="button"
              variant="ghost"
              size="xs"
              class="shrink-0"
              @click="openFileInTab(selectedFilePath)"
            >
              <ExternalLink class="size-3" />
              在新标签打开文件
            </Button>
          </div>
          <UnifiedDiffViewer
            :file-path="selectedFilePath"
            :diff="fileDiffData?.diff ?? ''"
            :is-binary="fileDiffData?.isBinary"
            :truncated="fileDiffData?.truncated"
            :loading="fileDiffLoading"
            :error="fileDiffError"
          />
        </div>
      </div>
    </div>

    <!-- 极简回滚确认弹窗（不堆常驻说明块，复选框无括号解释） -->
    <Dialog :open="rollbackOpen" @update:open="(value) => (rollbackOpen = value)">
      <DialogContent v-if="activeMember && selectedCheckpoint" class="max-w-md" data-testid="worktree-rollback-dialog">
        <DialogHeader>
          <DialogTitle>回滚成员 Worktree 代码？</DialogTitle>
          <DialogDescription>
            目标成员：{{ activeMember.name }}（{{ activeMember.worktree_branch }}）· 存档点：{{ checkpointLabel(selectedCheckpoint) }}
          </DialogDescription>
        </DialogHeader>

        <Alert v-if="actionError" variant="destructive">
          <AlertDescription>{{ actionError }}</AlertDescription>
        </Alert>

        <label class="flex cursor-pointer items-center gap-2 py-1 text-sm text-foreground">
          <input
            v-model="rollbackResetSession"
            type="checkbox"
            class="size-4 accent-primary"
          />
          <span>同时清空该成员会话记忆重新开始</span>
        </label>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" :disabled="actionBusy" @click="rollbackOpen = false">
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            :disabled="actionBusy"
            data-testid="worktree-rollback-confirm"
            @click="confirmRollback"
          >
            {{ actionBusy ? '回滚中…' : '确认回滚' }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
