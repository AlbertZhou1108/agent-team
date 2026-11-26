<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type { Component } from 'vue';
import { Activity, Bot, FileText, GitCompareArrows, Search, Wrench } from '@lucide/vue';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import type { RightPaneTab, SingletonRightTabKind } from '@/stores/right-pane-tabs';

export interface RecentTeamFileRef {
  path: string;
  sourceLabel?: string | null;
}

const props = defineProps<{
  openTabs: RightPaneTab[];
  isGitRepo: boolean;
  changedFilesCount: number;
  toolsCount: number;
  recentFiles: RecentTeamFileRef[];
}>();

const emit = defineEmits<{
  'open-singleton': [kind: Exclude<SingletonRightTabKind, 'launcher'>];
  'open-file': [file: RecentTeamFileRef];
}>();

const query = ref('');
const searchEl = ref<InstanceType<typeof Input> | null>(null);

interface LauncherEntry {
  kind: Exclude<SingletonRightTabKind, 'launcher'>;
  label: string;
  icon: Component;
  meta: string;
  disabled: boolean;
}

const openKinds = computed(() => new Set(props.openTabs.map((tab) => tab.kind)));

const coreEntries = computed<LauncherEntry[]>(() => [
  {
    kind: 'review',
    label: '评审',
    icon: GitCompareArrows,
    meta: !props.isGitRepo
      ? '需 Git 工作区'
      : props.changedFilesCount > 0
        ? `${props.changedFilesCount} 个改动文件`
        : openKinds.value.has('review')
          ? '已打开'
          : 'Git 工作区',
    disabled: !props.isGitRepo,
  },
  {
    kind: 'overview',
    label: '概览',
    icon: Activity,
    meta: openKinds.value.has('overview') ? '已打开' : '',
    disabled: false,
  },
  {
    kind: 'members',
    label: '成员',
    icon: Bot,
    meta: openKinds.value.has('members') ? '已打开' : '',
    disabled: false,
  },
  {
    kind: 'tools',
    label: '工具',
    icon: Wrench,
    meta: openKinds.value.has('tools')
      ? '已打开'
      : props.toolsCount > 0
        ? `${props.toolsCount} 项可用`
        : '',
    disabled: false,
  },
]);

const normalizedQuery = computed(() => query.value.trim().toLowerCase());

const filteredCore = computed(() => {
  const q = normalizedQuery.value;
  if (!q) return coreEntries.value;
  return coreEntries.value.filter(
    (entry) => entry.label.toLowerCase().includes(q) || entry.meta.toLowerCase().includes(q),
  );
});

const filteredFiles = computed(() => {
  const q = normalizedQuery.value;
  if (!q) return props.recentFiles;
  return props.recentFiles.filter(
    (file) => file.path.toLowerCase().includes(q) || (file.sourceLabel ?? '').toLowerCase().includes(q),
  );
});

const navigableItems = computed(() => [
  ...filteredCore.value
    .filter((entry) => !entry.disabled)
    .map((entry) => ({ key: `core:${entry.kind}`, run: () => emit('open-singleton', entry.kind) })),
  ...filteredFiles.value.map((file) => ({ key: `file:${file.path}`, run: () => emit('open-file', file) })),
]);

const activeIndex = ref(0);
watch(navigableItems, (list) => {
  if (!list.length) activeIndex.value = -1;
  else if (activeIndex.value < 0 || activeIndex.value >= list.length) activeIndex.value = 0;
}, { immediate: true });

const activeKey = computed(() => navigableItems.value[activeIndex.value]?.key ?? null);

function moveSelection(delta: number) {
  const total = navigableItems.value.length;
  if (!total) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
}

function onEnter() {
  const target = navigableItems.value[activeIndex.value] ?? navigableItems.value[0];
  target?.run();
}

onMounted(() => {
  void nextTick(() => {
    const el = searchEl.value?.$el as HTMLElement | undefined;
    const input = el?.tagName === 'INPUT' ? el : el?.querySelector('input');
    input?.focus();
  });
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-9 pb-6" data-testid="right-pane-launcher">
    <div class="mx-auto flex w-full max-w-md flex-col gap-4">
      <div class="relative">
        <Search class="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref="searchEl"
          v-model="query"
          size="sm"
          placeholder="搜索页面、插件或团队文件…"
          class="rounded-full pl-8"
          @keydown.arrow-down.prevent="moveSelection(1)"
          @keydown.arrow-up.prevent="moveSelection(-1)"
          @keydown.enter.prevent="onEnter"
        />
      </div>

      <div class="flex flex-col gap-0.5">
        <button
          v-for="entry in filteredCore"
          :key="entry.kind"
          type="button"
          :disabled="entry.disabled"
          :data-testid="`launcher-open-${entry.kind}`"
          :class="[
            'flex h-9 w-full items-center justify-between gap-3 rounded-(--component-chip-radius) px-2.5 text-left text-sm text-foreground transition-colors duration-(--component-feedback-duration) hover:bg-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:outline-ring',
            activeKey === `core:${entry.kind}` && !entry.disabled && 'bg-accent/70',
          ]"
          @click="emit('open-singleton', entry.kind)"
        >
          <span class="flex min-w-0 items-center gap-2.5">
            <component :is="entry.icon" class="size-4 shrink-0 text-muted-foreground" />
            <span class="truncate">{{ entry.label }}</span>
          </span>
          <span v-if="entry.meta" class="shrink-0 text-xs text-muted-foreground">{{ entry.meta }}</span>
        </button>
      </div>

      <template v-if="filteredFiles.length">
        <Separator size="full" />
        <div class="flex flex-col gap-1">
          <p class="px-2.5 text-xs text-muted-foreground">近期聊天引用文件</p>
          <button
            v-for="file in filteredFiles"
            :key="file.path"
            type="button"
            :class="[
              'flex h-9 w-full items-center justify-between gap-3 rounded-(--component-chip-radius) px-2.5 text-left text-xs text-foreground transition-colors duration-(--component-feedback-duration) hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring',
              activeKey === `file:${file.path}` && 'bg-accent/70',
            ]"
            @click="emit('open-file', file)"
          >
            <span class="flex min-w-0 items-center gap-2.5">
              <FileText class="size-3.5 shrink-0 text-muted-foreground" />
              <span class="truncate font-mono">{{ file.path }}</span>
            </span>
            <span v-if="file.sourceLabel" class="shrink-0 text-muted-foreground">{{ file.sourceLabel }}</span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
