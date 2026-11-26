<script setup lang="ts">
import type { Component } from 'vue';
import { Activity, Bot, ChevronsRight, FileText, GitCompareArrows, Plus, Wrench, X } from '@lucide/vue';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import type { RightPaneTab, RightPaneTabKind } from '@/stores/right-pane-tabs';

const props = defineProps<{
  tabs: RightPaneTab[];
  activeTabId: string | null;
  showCollapse?: boolean;
}>();

const emit = defineEmits<{
  select: [tabId: string];
  close: [tabId: string];
  'new-tab': [];
  collapse: [];
}>();

const KIND_ICONS: Record<RightPaneTabKind, Component> = {
  overview: Activity,
  members: Bot,
  review: GitCompareArrows,
  tools: Wrench,
  file: FileText,
  launcher: Plus,
};

function iconFor(kind: RightPaneTabKind): Component {
  return KIND_ICONS[kind];
}

function onSelect(value: string | number) {
  const next = String(value);
  if (props.tabs.some((tab) => tab.id === next)) emit('select', next);
}

function onAuxClick(event: MouseEvent, tabId: string) {
  if (event.button === 1) {
    event.preventDefault();
    emit('close', tabId);
  }
}
</script>

<template>
  <!-- 顶部浏览器式标签栏：最左侧承载收起按钮（C05），中间可滚标签页，右侧固定「+」新标签入口。 -->
  <div class="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
    <Button
      v-if="showCollapse"
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="收起右侧栏"
      title="收起右侧栏"
      data-testid="right-pane-collapse-btn"
      class="hidden shrink-0 text-muted-foreground transition-[transform,color,background-color] duration-(--component-feedback-duration) hover:text-foreground active:scale-[0.97] xl:inline-flex"
      @click="emit('collapse')"
    >
      <ChevronsRight class="size-3.5" />
    </Button>
    <span
      v-if="showCollapse"
      class="hidden h-4 w-px shrink-0 bg-border xl:block"
      aria-hidden="true"
    />
    <Tabs
      :model-value="activeTabId ?? ''"
      class="min-w-0 shrink overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      @update:model-value="onSelect"
    >
      <TabsList
        variant="underline"
        size="xs"
        aria-label="右侧工作区标签页"
        class="inline-flex min-w-0 items-center gap-1"
      >
        <div
          v-for="tab in tabs"
          :key="tab.id"
          :data-active="activeTabId === tab.id ? 'true' : 'false'"
          :class="[
            'right-tab-item group relative inline-flex h-7 min-w-16 max-w-44 shrink-0 items-center rounded-(--component-chip-radius) border',
            activeTabId === tab.id
              ? 'border-(--component-tab-active-border) bg-(--component-tab-active-bg) text-foreground'
              : 'border-transparent text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:hover:bg-accent/60 [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground',
          ]"
          @auxclick="onAuxClick($event, tab.id)"
        >
          <TabsTrigger
            :value="tab.id"
            variant="underline"
            size="xs"
            :title="tab.filePath ?? tab.title"
            class="h-full min-w-0 flex-1 justify-start gap-1.5 pl-2.5 pr-6 text-(length:--component-control-sm-font-size) data-[state=active]:after:hidden"
          >
            <component :is="iconFor(tab.kind)" class="size-3.5 shrink-0" />
            <span class="min-w-0 truncate">{{ tab.title }}</span>
          </TabsTrigger>
          <button
            type="button"
            :aria-label="`关闭 ${tab.title}`"
            :title="`关闭 ${tab.title}`"
            :class="[
              'absolute right-1 top-1/2 grid size-4.5 -translate-y-1/2 place-items-center rounded-(--component-chip-radius) text-muted-foreground transition-[opacity,background-color,color] duration-(--component-feedback-duration) hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring',
              activeTabId === tab.id
                ? 'opacity-70 hover:opacity-100'
                : 'opacity-70 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-75',
            ]"
            @click.stop="emit('close', tab.id)"
          >
            <X class="size-3" />
          </button>
        </div>
      </TabsList>
    </Tabs>

    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="打开新标签页"
      title="打开新标签页"
      data-testid="right-pane-new-tab"
      class="shrink-0 text-muted-foreground hover:text-foreground"
      @click="emit('new-tab')"
    >
      <Plus class="size-3.5" />
    </Button>
  </div>
</template>
