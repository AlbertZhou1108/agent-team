<script setup lang="ts">
import { Check, Pencil, Undo2, X, Zap } from '@lucide/vue';
import { Button } from '@/components/ui/button';

withDefaults(defineProps<{
  editing: boolean;
  busy?: boolean;
}>(), {
  busy: false,
});

const emit = defineEmits<{
  cancelEdit: [];
  saveEdit: [];
  interrupt: [];
  startEdit: [];
  withdraw: [];
}>();
</script>

<template>
  <template v-if="editing">
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      class="directive-icon-btn"
      :disabled="busy"
      title="取消编辑 (Esc)"
      aria-label="取消编辑"
      data-testid="directive-cancel-edit-btn"
      @click="emit('cancelEdit')"
    >
      <X />
    </Button>
    <Button
      type="button"
      variant="default"
      size="icon-xs"
      class="directive-icon-btn"
      :disabled="busy"
      title="保存修改 (⌘/Ctrl+Enter)"
      aria-label="保存修改"
      data-testid="directive-save-edit-btn"
      @click="emit('saveEdit')"
    >
      <Check />
    </Button>
  </template>
  <template v-else>
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      class="directive-icon-btn"
      :disabled="busy"
      title="插队打断执行"
      aria-label="插队打断执行"
      data-testid="directive-interrupt-btn"
      @click="emit('interrupt')"
    >
      <Zap />
    </Button>
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      class="directive-icon-btn"
      :disabled="busy"
      title="编辑排队指令"
      aria-label="编辑排队指令"
      data-testid="directive-edit-btn"
      @click="emit('startEdit')"
    >
      <Pencil />
    </Button>
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      class="directive-icon-btn"
      :disabled="busy"
      title="撤回排队指令"
      aria-label="撤回排队指令"
      data-testid="directive-withdraw-btn"
      @click="emit('withdraw')"
    >
      <Undo2 />
    </Button>
  </template>
</template>
