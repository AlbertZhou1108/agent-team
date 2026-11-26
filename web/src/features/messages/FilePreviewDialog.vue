<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Check, Copy, WrapText } from '@lucide/vue';
import { useClipboard } from '@vueuse/core';
import { api } from '@/shared/api/client';
import type { FilePreviewResult } from '@/shared/api/raw-types';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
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
import { SectionBlock } from '@/components/panel';
import MarkdownRenderer from '@/components/ai-elements/MarkdownRenderer.vue';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  groupId: string;
  filePath: string;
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
  if (!open.value || !props.groupId || !props.filePath) return;
  const seq = ++loadSeq;
  loading.value = true;
  error.value = '';
  result.value = null;
  try {
    const fetched = await api.previewTeamFile(props.groupId, props.filePath);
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
  () => [open.value, props.groupId, props.filePath] as const,
  ([isOpen]) => {
    if (isOpen) {
      rawMode.value = false;
      void load();
    }
  },
  { immediate: true },
);
</script>

<template>
  <Dialog :open="open" @update:open="(value) => (open = value)">
    <DialogContent class="flex max-h-[82vh] max-w-2xl flex-col overflow-hidden" data-testid="file-preview-dialog">
      <DialogHeader>
        <DialogTitle class="flex flex-wrap items-center gap-2 pr-6">
          <span class="min-w-0 truncate font-mono text-sm">{{ resolvedPath }}</span>
          <Badge v-if="result" variant="outline" size="xs">
            {{ result.rootKind === 'worktree' ? `worktree · ${result.memberName ?? ''}` : '主工作区' }}
          </Badge>
          <Badge v-if="result?.truncated" variant="warning" size="xs">已截断（仅预览前 128 KB）</Badge>
        </DialogTitle>
        <DialogDescription>
          只读预览团队工作区或受管 worktree 内的文档；严格受限于当前团队目录边界。
        </DialogDescription>
      </DialogHeader>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="outline" size="xs" @click="copyPath(filePath)">
            <Transition name="icon-pop" mode="out-in">
              <Check v-if="pathCopied" key="dialog-path-check" class="size-3.5" />
              <Copy v-else key="dialog-path-copy" class="size-3.5" />
            </Transition>
            复制路径
          </Button>
          <Button
            v-if="showCode"
            type="button"
            variant="ghost"
            size="xs"
            :aria-pressed="wrap"
            @click="wrap = !wrap"
          >
            <WrapText class="size-3.5" />
            {{ wrap ? '不换行' : '自动换行' }}
          </Button>
          <Button
            v-if="showCode && result"
            type="button"
            variant="ghost"
            size="xs"
            @click="copyCode(result.content)"
          >
            <Transition name="icon-pop" mode="out-in">
              <Check v-if="codeCopied" key="dialog-code-check" class="size-3.5" />
              <Copy v-else key="dialog-code-copy" class="size-3.5" />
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
        </div>
        <span v-if="result" class="text-xs text-muted-foreground tabular-nums">{{ result.size }} 字节</span>
      </div>

      <Alert v-if="error" variant="destructive" data-testid="file-preview-error">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>

      <div v-else-if="loading" class="py-8 text-center text-sm text-muted-foreground">正在读取文件…</div>

      <SectionBlock v-else-if="isMarkdown && !rawMode && result" as="div" :container="false" tone="muted" size="sm" class="min-h-0 flex-1 overflow-auto p-3">
        <MarkdownRenderer :content="result.content" />
      </SectionBlock>

      <CodeBlock v-else-if="result" size="sm" class="min-h-0 flex-1 bg-muted/40">
        <CodeBlockContent line-numbers :wrap="wrap" class="flex-1 leading-6">
          <CodeBlockLine v-for="(tokens, idx) in highlightedLines" :key="idx">
            <CodeBlockToken v-for="(token, tIdx) in tokens" :key="tIdx" :token="token" />
          </CodeBlockLine>
        </CodeBlockContent>
      </CodeBlock>
    </DialogContent>
  </Dialog>
</template>
