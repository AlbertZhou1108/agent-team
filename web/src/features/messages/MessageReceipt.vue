<script setup lang="ts">
import { computed } from 'vue';
import { CircleHelp, LoaderCircle, TriangleAlert } from '@lucide/vue';
import { directiveStatus } from './directive-status';
import type { TeamDirectiveReceipt } from '@/shared/api/raw-types';

const props = defineProps<{
  receipt: TeamDirectiveReceipt;
  /** 就地编辑态时左侧留空，由编辑框自身表达状态。 */
  editing?: boolean;
}>();

const emit = defineEmits<{ open: [receipt: TeamDirectiveReceipt] }>();

const state = computed(() => directiveStatus(props.receipt, { editing: props.editing }));

const tagIcon = computed(() => (state.value.tone === 'info' ? CircleHelp : TriangleAlert));

function onClick() {
  if (state.value.interactive) emit('open', props.receipt);
}
</script>

<template>
  <!-- 气泡左侧单一状态位（6 态收敛）：
       - delivered / editing：留空不显示
       - queued：纯转圈 Loading（无文字 Tag）
       - 异常 / 失败 / 待核实：可点击语义 Tag，点开投递详情弹窗 -->
  <span
    v-if="state.display !== 'hidden'"
    class="message-receipt-slot"
    aria-live="polite"
  >
    <span
      v-if="state.display === 'spinner'"
      class="message-receipt-spinner"
      role="status"
      aria-label="排队中"
      title="排队中"
    >
      <LoaderCircle class="size-3.5 message-receipt-spin text-muted-foreground" aria-hidden="true" />
    </span>
    <button
      v-else
      type="button"
      class="message-receipt-error-tag"
      :data-tone="state.tone"
      :aria-label="`${state.label}，查看详情`"
      :title="`${state.label}，点击查看详情`"
      @click="onClick"
    >
      <component :is="tagIcon" class="size-3 shrink-0" aria-hidden="true" />
      <span>{{ state.label }}</span>
    </button>
  </span>
</template>
