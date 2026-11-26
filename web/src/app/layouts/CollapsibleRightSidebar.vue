<script setup lang="ts" generic="T extends string">
import type { Component } from 'vue';
import { ChevronsLeft } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import { Surface } from '@/components/surface';
import SidebarCollapseButton from './SidebarCollapseButton.vue';

withDefaults(defineProps<{
  collapsed: boolean;
  collapsedActions?: { value: T; label: string; icon: Component }[];
  activeAction?: T;
  desktopOnlyToggle?: boolean;
  flushTop?: boolean;
  topToggle?: boolean;
}>(), { collapsedActions: () => [], desktopOnlyToggle: false, flushTop: false, topToggle: false });
const emit = defineEmits<{
  'update:collapsed': [value: boolean];
  action: [value: T];
}>();
</script>

<template>
  <!-- 本组件职能上就是上下文面板载体:全贴边贴右缘（L0b），左侧 1px 发丝线分隔。 -->
  <Surface
    role="context-panel"
    as="aside"
    :class="[
      'flex min-h-0 min-w-0 flex-col overflow-hidden border-l border-border text-card-foreground',
      topToggle ? 'gap-0 p-0' : flushTop ? 'gap-0 pb-3 pt-0' : 'gap-4 py-4',
    ]"
  >
    <!-- C05 顶部折叠态展开区：与展开态 h-10 标签栏底边发丝线严格齐平 -->
    <div
      v-if="topToggle && collapsed"
      :class="['right-rail-reveal h-10 shrink-0 items-center justify-center border-b border-border', desktopOnlyToggle ? 'hidden xl:flex' : 'flex']"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="展开右侧栏"
        title="展开右侧栏"
        data-testid="right-pane-expand-btn"
        class="text-muted-foreground transition-[transform,color,background-color] duration-(--component-feedback-duration) hover:text-foreground active:scale-[0.97]"
        @click="emit('update:collapsed', false)"
      >
        <ChevronsLeft class="size-3.5" />
      </Button>
    </div>

    <div v-show="!collapsed" class="right-pane-body-reveal flex min-h-0 flex-1 flex-col">
      <slot />
    </div>

    <div
      v-if="collapsed && collapsedActions.length"
      :class="['right-rail-reveal flex flex-col items-center gap-2 px-2', (topToggle || flushTop) && 'pt-3']"
    >
      <Button
        v-for="action in collapsedActions"
        :key="action.value"
        :variant="activeAction === action.value ? 'secondary' : 'ghost'"
        size="icon-md"
        :aria-label="action.label"
        :title="action.label"
        @click="emit('action', action.value)"
      ><component :is="action.icon" /></Button>
    </div>

    <div
      v-if="!topToggle"
      :class="['mt-auto w-full shrink-0', flushTop && !collapsed && 'border-t border-border pt-2.5', collapsed ? 'px-2' : 'px-4', desktopOnlyToggle && 'hidden xl:block']"
    >
      <SidebarCollapseButton
        side="right"
        :collapsed="collapsed"
        :class="collapsed && 'justify-center px-0'"
        @toggle="emit('update:collapsed', !collapsed)"
      />
    </div>
  </Surface>
</template>
