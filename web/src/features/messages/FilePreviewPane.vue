<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Check, Copy, FileText, WrapText } from '@lucide/vue';
import { useClipboard } from '@vueuse/core';
import { api } from '@/shared/api/client';
import type { FilePreviewResult } from '@/shared/api/raw-types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockLine,
  CodeBlockToken,
  languageFromPath,
  useHighlightedCode,
} from '@/components/ui/code-block';
import PanelState from '@/components/panel/PanelState.vue';
import MarkdownRenderer from '@/components/ai-elements/MarkdownRenderer.vue';

const props = defineProps<{
  groupId: string;
  filePath: string;
  memberId?: string | null;
}>();

const loading = ref(false);
const error = ref('');
const result = ref<FilePreviewResult | null>(null);
const rawMode = ref(false);
const wrap = ref(false);
const { copy: copyPath, copied: pathCopied } = useClipboard({ copiedDuring: 1500, legacy: true });
const { copy: copyCode, copied: codeCopied } = useClipboard({ copiedDuring: 1500, legacy: true });

const resolvedPath = computed(() => result.value?.path ?? props.filePath);
const isMarkdown = computed(() => /\.(?:md|markdown)$/i.test(resolvedPath.value));
const showCode = computed(() => Boolean(result.value) && (!isMarkdown.value || rawMode.value));
const codeLanguage = computed(() => languageFromPath(resolvedPath.value));
const highlightedLines = useHighlightedCode(
  () => (showCode.value ? (result.value?.content ?? '') : ''),
  codeLanguage,
);

let loadSeq = 0;

async function load() {
  if (!props.groupId || !props.filePath) return;
  const seq = ++loadSeq;
  loading.value = true;
  error.value = '';
  result.value = null;
  try {
    const fetched = await api.previewTeamFile(props.groupId, props.filePath, props.memberId ?? undefined);
    if (seq !== loadSeq) return;
    result.value = fetched;
  } catch (cause) {
    if (seq !== loadSeq) return;
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

watch(
  () => [props.groupId, props.filePath, props.memberId] as const,
  () => {
    rawMode.value = false;
    void load();
  },
  { immediate: true },
);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="file-preview-pane">
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        <span class="min-w-0 truncate font-mono text-xs text-foreground" :title="resolvedPath">
          {{ resolvedPath }}
        </span>
        <Badge v-if="result" variant="outline" size="xs">
          {{ result.rootKind === 'worktree' ? `worktree · ${result.memberName ?? ''}` : '主工作区' }}
        </Badge>
        <Badge v-if="result?.truncated" variant="warning" size="xs">已截断</Badge>
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-1">
        <Button type="button" variant="ghost" size="xs" @click="copyPath(filePath)">
          <Transition name="icon-pop" mode="out-in">
            <Check v-if="pathCopied" key="path-check" class="size-3" />
            <Copy v-else key="path-copy" class="size-3" />
          </Transition>
          复制路径
        </Button>
        <Button
          v-if="showCode"
          type="button"
          variant="ghost"
          size="xs"
          :aria-pressed="wrap"
          data-testid="file-preview-wrap-btn"
          @click="wrap = !wrap"
        >
          <WrapText class="size-3" />
          {{ wrap ? '不换行' : '自动换行' }}
        </Button>
        <Button
          v-if="showCode && result"
          type="button"
          variant="ghost"
          size="xs"
          data-testid="file-preview-copy-code-btn"
          @click="copyCode(result.content)"
        >
          <Transition name="icon-pop" mode="out-in">
            <Check v-if="codeCopied" key="code-check" class="size-3" />
            <Copy v-else key="code-copy" class="size-3" />
          </Transition>
          {{ codeCopied ? '已复制' : '复制内容' }}
        </Button>
        <Button
          v-if="result && isMarkdown"
          type="button"
          variant="ghost"
          size="xs"
          @click="rawMode = !rawMode"
        >
          {{ rawMode ? '渲染预览' : '源码原文' }}
        </Button>
        <span v-if="result" class="ml-1 text-xs tabular-nums text-muted-foreground">{{ result.size }} B</span>
      </div>
    </div>

    <div v-if="error" class="p-3">
      <Alert variant="destructive">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>
    </div>
    <PanelState v-else-if="loading" loading title="正在读取文件" />
    <PanelState v-else-if="!result" :icon="FileText" title="无法读取文件" />
    <div v-else-if="isMarkdown && !rawMode" class="min-h-0 flex-1 overflow-auto bg-card px-4 py-3">
      <MarkdownRenderer :content="result.content" />
    </div>
    <CodeBlock
      v-else
      size="sm"
      class="min-h-0 flex-1 rounded-none border-0 bg-card dark:bg-card"
      data-testid="file-preview-code-block"
    >
      <CodeBlockContent line-numbers :wrap="wrap" class="flex-1 px-3 py-3 leading-6">
        <CodeBlockLine v-for="(tokens, idx) in highlightedLines" :key="idx">
          <CodeBlockToken v-for="(token, tIdx) in tokens" :key="tIdx" :token="token" />
        </CodeBlockLine>
      </CodeBlockContent>
    </CodeBlock>
  </div>
</template>
