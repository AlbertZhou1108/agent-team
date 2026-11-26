<script setup lang="ts">
import {
  CodeBlock as UiCodeBlock,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  CodeBlockToken,
  useHighlightedCode,
} from '@/components/ui/code-block';

const props = withDefaults(
  defineProps<{
    code: string;
    language?: string;
    maxHeight?: string;
  }>(),
  {
    language: 'json',
    maxHeight: '18rem',
  },
);

const lines = useHighlightedCode(
  () => props.code,
  () => props.language,
);
</script>

<template>
  <UiCodeBlock size="sm">
    <CodeBlockHeader class="justify-between">
      <CodeBlockTitle class="font-mono text-xs uppercase tracking-wide text-muted-foreground">
        {{ language }}
      </CodeBlockTitle>
      <CodeBlockCopyButton :value="code" />
    </CodeBlockHeader>
    <CodeBlockContent :style="{ maxHeight }" class="text-xs leading-5">
      <CodeBlockLine v-for="(line, index) in lines" :key="index">
        <CodeBlockToken v-for="(token, tIdx) in line" :key="tIdx" :token="token" />
      </CodeBlockLine>
    </CodeBlockContent>
  </UiCodeBlock>
</template>
