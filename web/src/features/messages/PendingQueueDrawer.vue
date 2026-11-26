<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from '@lucide/vue';
import { Surface } from '@/components/surface';
import { Button } from '@/components/ui/button';
import type { PendingQueueItem, ToolApprovalDecision } from '@/shared/api/raw-types';
import {
  initialPendingDrawerState,
  reconcilePendingDrawerState,
  stepPendingDrawerIndex,
} from './pending-queue';
import InteractionCard from './InteractionCard.vue';
import ToolApprovalDrawerItem from './ToolApprovalDrawerItem.vue';

const props = withDefaults(defineProps<{
  items: PendingQueueItem[];
  scopeKey: string;
  busyId?: string | null;
}>(), {
  busyId: null,
});

const emit = defineEmits<{
  resolveApproval: [id: string, decision: ToolApprovalDecision];
  answered: [];
}>();

const state = ref(initialPendingDrawerState());

watch(
  () => props.scopeKey,
  () => {
    state.value = initialPendingDrawerState();
  },
);

watch(
  () => props.items.map((item) => item.id),
  (ids) => {
    state.value = reconcilePendingDrawerState(state.value, ids);
  },
  { immediate: true },
);

const count = computed(() => props.items.length);
const hasItems = computed(() => count.value > 0);
const currentItem = computed<PendingQueueItem | null>(() => {
  if (!props.items.length) return null;
  const idx = Math.min(state.value.activeIndex, props.items.length - 1);
  return props.items[idx] ?? props.items[0] ?? null;
});
// 清空瞬间的退场过渡期间保留最后一帧渲染内容，避免抽屉收起动画闪白。
const renderedItem = ref<PendingQueueItem | null>(null);
watch(currentItem, (next) => {
  if (next) renderedItem.value = next;
}, { immediate: true });
watch(() => props.scopeKey, () => {
  renderedItem.value = null;
});
const activeNumber = computed(() => (count.value ? Math.min(state.value.activeIndex, count.value - 1) + 1 : 0));
const stepShift = computed(() => (state.value.direction === 'back' ? '-12px' : '12px'));

function toggleOpen() {
  if (!hasItems.value) return;
  const nextOpen = !state.value.open;
  state.value = {
    ...state.value,
    open: nextOpen,
    manuallyCollapsed: !nextOpen,
  };
}

function step(delta: -1 | 1) {
  state.value = stepPendingDrawerIndex(state.value, count.value, delta);
}
</script>

<template>
  <!-- M2: 固定数量条出现/清空采用 grid-template-rows + opacity 平滑展开/收起；
       M1: 上滑抽屉内容常驻 DOM（禁 v-if），保证对称原地展开与退场。 -->
  <div
    class="pending-drawer-presence"
    :data-present="hasItems"
    :aria-hidden="!hasItems"
    :inert="!hasItems"
  >
    <div class="pending-drawer-presence-inner">
      <div class="pending-drawer-shell px-4 pb-1.5">
        <!-- M1: 展开抽屉体（overlay 语义层，max-h-[42vh]） -->
        <div
          class="pending-drawer-sheet-wrap"
          :data-open="hasItems && state.open"
          :aria-hidden="!hasItems || !state.open"
          :inert="!hasItems || !state.open"
        >
          <div class="pending-drawer-sheet-inner">
            <Surface
              role="overlay"
              data-testid="pending-queue-drawer"
              class="pending-drawer-panel mb-1.5 flex max-h-[42vh] flex-col overflow-hidden border text-popover-foreground"
            >
              <div class="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                <span class="text-xs font-medium text-foreground tabular-nums">
                  待处理 · {{ activeNumber }} / {{ count }}
                </span>
                <div class="flex items-center gap-1">
                  <Button
                    v-if="count > 1"
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    class="directive-icon-btn"
                    title="上一项"
                    aria-label="上一项待处理"
                    @click="step(-1)"
                  >
                    <ChevronLeft />
                  </Button>
                  <Button
                    v-if="count > 1"
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    class="directive-icon-btn"
                    title="下一项"
                    aria-label="下一项待处理"
                    @click="step(1)"
                  >
                    <ChevronRight />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    class="directive-icon-btn"
                    title="收起待处理抽屉"
                    aria-label="收起待处理抽屉"
                    @click="toggleOpen"
                  >
                    <ChevronDown />
                  </Button>
                </div>
              </div>

              <div class="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
                <div class="pending-swap-host" :style="{ '--step-shift': stepShift }">
                  <Transition name="pending-swap" mode="out-in">
                    <div v-if="renderedItem" :key="renderedItem.id">
                      <ToolApprovalDrawerItem
                        v-if="renderedItem.queueKind === 'tool_approval'"
                        :approval="renderedItem"
                        :busy="busyId === renderedItem.id"
                        @resolve="emit('resolveApproval', renderedItem.id, $event)"
                      />
                      <InteractionCard
                        v-else
                        :interaction="renderedItem"
                        embedded
                        @answered="emit('answered')"
                      />
                    </div>
                  </Transition>
                </div>
              </div>
            </Surface>
          </div>
        </div>

        <!-- 底吸固定数量条（36px 高度，仅显示总数量，禁止拆写类型） -->
        <button
          type="button"
          data-testid="pending-queue-bar"
          class="flex h-9 w-full items-center justify-between gap-2 rounded-(--component-control-radius) border border-border bg-secondary px-3 text-left transition-colors outline-none hover:bg-(--state-hover) focus-visible:ring-2 focus-visible:ring-ring/50"
          :aria-expanded="state.open"
          :aria-label="`${count} 项待处理，${state.open ? '收起' : '展开'}待处理抽屉`"
          @click="toggleOpen"
        >
          <span class="flex min-w-0 items-center gap-2">
            <span class="size-2 shrink-0 rounded-full bg-(--warning)" aria-hidden="true" />
            <span class="truncate text-xs font-medium text-foreground tabular-nums">{{ count }} 项待处理</span>
          </span>
          <ChevronDown v-if="state.open" class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <ChevronUp v-else class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* M2: 数量条整体出现/消失 */
.pending-drawer-presence {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  pointer-events: none;
  transition:
    grid-template-rows var(--component-disclosure-duration) var(--component-disclosure-easing),
    opacity var(--component-disclosure-duration) var(--component-disclosure-easing);
}

.pending-drawer-presence[data-present='true'] {
  grid-template-rows: 1fr;
  opacity: 1;
  pointer-events: auto;
}

.pending-drawer-presence-inner {
  min-height: 0;
  overflow: hidden;
}

/* M1: 统一待处理抽屉从数量条上缘展开/原路退回 */
.pending-drawer-sheet-wrap {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
  transition:
    grid-template-rows var(--component-overlay-duration) var(--component-overlay-exit-easing),
    opacity var(--component-overlay-duration) var(--component-overlay-exit-easing),
    transform var(--component-overlay-duration) var(--component-overlay-exit-easing);
}

.pending-drawer-sheet-wrap[data-open='true'] {
  grid-template-rows: 1fr;
  opacity: 1;
  transform: translateY(0);
  pointer-events: auto;
  transition:
    grid-template-rows var(--component-overlay-duration) var(--component-overlay-enter-easing),
    opacity var(--component-overlay-duration) var(--component-overlay-enter-easing),
    transform var(--component-overlay-duration) var(--component-overlay-enter-easing);
}

.pending-drawer-sheet-inner {
  min-height: 0;
  overflow: hidden;
}

/* M3: 抽屉内容区切换（上一项 / 下一项 / 处理完推进） */
.pending-swap-enter-active {
  transition:
    opacity var(--component-content-duration) var(--component-content-easing),
    transform var(--component-content-duration) var(--component-content-easing);
}

.pending-swap-leave-active {
  transition: opacity var(--component-feedback-duration) var(--component-content-easing);
}

.pending-swap-enter-from {
  opacity: 0;
  transform: translateX(var(--step-shift, 12px));
}

.pending-swap-leave-to {
  opacity: 0;
}

:global(html[data-motion='reduced']) .pending-drawer-presence,
:global(html[data-motion='reduced']) .pending-drawer-sheet-wrap,
:global(html[data-motion='reduced']) .pending-swap-enter-active,
:global(html[data-motion='reduced']) .pending-swap-leave-active {
  transition: none;
}

:global(html[data-motion='reduced']) .pending-drawer-sheet-wrap,
:global(html[data-motion='reduced']) .pending-swap-enter-from {
  transform: none;
}
</style>
