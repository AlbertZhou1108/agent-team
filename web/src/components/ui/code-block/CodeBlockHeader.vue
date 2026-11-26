<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <div
    data-slot="code-block-header"
    :class="cn(
      'flex min-w-0 shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2 text-muted-foreground group-data-[variant=destructive]/code-block:text-destructive group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:py-1.5 *:has-[>[data-slot=code-block-title]]:min-w-0',
      props.class,
    )"
  >
    <slot />
  </div>
</template>
