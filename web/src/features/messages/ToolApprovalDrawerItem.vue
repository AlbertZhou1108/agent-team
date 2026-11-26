<script setup lang="ts">
import { computed } from 'vue';
import { ShieldAlert } from '@lucide/vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { hostDisplayLabel } from '@/shared/models/host-labels';
import type { ToolApprovalDecision, ToolApprovalQueueItem } from '@/shared/api/raw-types';
import { toolApprovalKindLabel, toolApprovalPreview } from './pending-queue';

const props = withDefaults(defineProps<{
  approval: ToolApprovalQueueItem;
  busy?: boolean;
}>(), {
  busy: false,
});

const emit = defineEmits<{
  resolve: [decision: ToolApprovalDecision];
}>();

const kindLabel = computed(() => toolApprovalKindLabel(props.approval.toolKind));
const preview = computed(() => toolApprovalPreview(props.approval));
</script>

<template>
  <div
    class="flex min-w-0 flex-col gap-2.5"
    data-testid="tool-approval-drawer-item"
    :data-approval-id="approval.id"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        <ShieldAlert class="size-4 shrink-0 text-(--warning)" aria-hidden="true" />
        <span class="truncate text-sm font-medium text-foreground">{{ approval.actorName }}</span>
        <span class="text-xs text-muted-foreground">· {{ hostDisplayLabel(approval.host) }}</span>
        <Badge variant="warning" size="xs">{{ kindLabel }}</Badge>
      </div>
      <span class="shrink-0 text-xs text-muted-foreground">无自动超时</span>
    </div>

    <p v-if="approval.summary" class="text-sm leading-snug text-foreground wrap-anywhere">
      {{ approval.summary }}
    </p>

    <pre
      v-if="preview.code"
      class="max-h-36 overflow-auto rounded-(--component-control-radius) border border-border bg-muted/50 px-3 py-2 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap wrap-anywhere"
    ><code>{{ preview.code }}</code></pre>

    <div class="flex flex-wrap items-center justify-end gap-2 pt-0.5">
      <Button
        type="button"
        variant="outline"
        size="xs"
        class="text-destructive"
        :disabled="busy"
        data-testid="approval-deny-btn"
        @click="emit('resolve', 'deny')"
      >
        拒绝
      </Button>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        :disabled="busy || !preview.allowSessionEligible"
        :title="preview.allowSessionEligible ? '本会话内自动放行同类操作（重置会话或重启后失效）' : '该操作不支持会话级同类放行'"
        data-testid="approval-allow-session-btn"
        @click="emit('resolve', 'allow_session')"
      >
        {{ preview.allowSessionLabel }}
      </Button>
      <Button
        type="button"
        variant="default"
        size="xs"
        :disabled="busy"
        data-testid="approval-allow-once-btn"
        @click="emit('resolve', 'allow_once')"
      >
        本次允许
      </Button>
    </div>
  </div>
</template>
