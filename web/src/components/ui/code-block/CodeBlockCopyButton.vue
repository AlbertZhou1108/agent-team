<script setup lang="ts">
import type { PrimitiveProps } from 'reka-ui';
import type { HTMLAttributes } from 'vue';
import type { ButtonVariants } from '@/components/ui/button';
import { Check, Copy } from '@lucide/vue';
import { useClipboard } from '@vueuse/core';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<PrimitiveProps & {
  value: string;
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  class?: HTMLAttributes['class'];
}>(), {
  as: 'button',
  variant: 'ghost',
  size: 'icon-xs',
});

const { copy, copied } = useClipboard({ copiedDuring: 1500, legacy: true });
</script>

<template>
  <Button
    v-bind="$attrs"
    data-slot="code-block-copy-button"
    :data-copied="copied || undefined"
    :as="as"
    :as-child="asChild"
    :variant="variant"
    :size="size"
    :aria-label="copied ? '已复制' : '复制代码'"
    :title="copied ? '已复制' : '复制代码'"
    :class="cn('', props.class)"
    @click="copy(props.value)"
  >
    <Transition name="icon-pop" mode="out-in">
      <Check v-if="copied" key="check" />
      <Copy v-else key="copy" />
    </Transition>
  </Button>
  <span aria-live="polite" class="sr-only">{{ copied ? '已复制' : '' }}</span>
</template>
