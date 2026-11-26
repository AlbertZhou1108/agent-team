<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import { FileCode2 } from '@lucide/vue';
import PanelState from '@/components/panel/PanelState.vue';
import {
  CodeBlockToken,
  languageFromPath,
  loadHighlighter,
  type HighlightedToken,
} from '@/components/ui/code-block';
import type { Highlighter } from '@/components/ui/code-block/highlighter';
import { NoteBlock } from '@/components/ui/note-block';
import { parseUnifiedDiff } from './unified-diff';

const props = defineProps<{
  diff: string;
  filePath?: string;
  isBinary?: boolean;
  truncated?: boolean;
  loading?: boolean;
  error?: string;
}>();

const rows = computed(() => parseUnifiedDiff(props.diff));
const language = computed(() => languageFromPath(props.filePath ?? ''));
const highlighter = shallowRef<Highlighter | null>(null);

watch(language, (lang, _, onCleanup) => {
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  highlighter.value = null;
  if (!lang || lang === 'plaintext') return;
  loadHighlighter(lang)
    .then((loaded) => {
      if (!cancelled) highlighter.value = loaded;
    })
    .catch(() => {});
}, { immediate: true });

// 按 hunk 分别串联旧侧（context + del）与新侧（context + add）做高亮，避免删增行交错打乱多行语法状态。
const rowTokens = computed<Array<HighlightedToken[] | null>>(() => {
  const current = highlighter.value;
  if (!current || !rows.value.length) return rows.value.map(() => null);

  const output: Array<HighlightedToken[] | null> = rows.value.map(() => null);
  let oldIndices: number[] = [];
  let newIndices: number[] = [];

  const flushHunk = () => {
    if (oldIndices.length) {
      const oldLines = current.highlight(oldIndices.map((idx) => rows.value[idx].text).join('\n')).lines;
      oldIndices.forEach((rowIdx, lineIdx) => {
        if (rows.value[rowIdx]?.kind === 'del') output[rowIdx] = oldLines[lineIdx] ?? null;
      });
    }
    if (newIndices.length) {
      const newLines = current.highlight(newIndices.map((idx) => rows.value[idx].text).join('\n')).lines;
      newIndices.forEach((rowIdx, lineIdx) => {
        output[rowIdx] = newLines[lineIdx] ?? null;
      });
    }
    oldIndices = [];
    newIndices = [];
  };

  rows.value.forEach((row, index) => {
    if (row.kind === 'hunk') {
      flushHunk();
      return;
    }
    if (row.kind === 'del') oldIndices.push(index);
    else if (row.kind === 'add') newIndices.push(index);
    else {
      oldIndices.push(index);
      newIndices.push(index);
    }
  });
  flushHunk();

  return output;
});
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden bg-card" data-testid="unified-diff-viewer">
    <PanelState v-if="loading" loading title="正在加载差异" />
    <div v-else-if="error" class="p-3">
      <NoteBlock size="sm">{{ error }}</NoteBlock>
    </div>
    <PanelState
      v-else-if="isBinary"
      :icon="FileCode2"
      title="二进制文件"
      description="当前文件为二进制内容，不展示逐行文本差异。"
    />
    <PanelState
      v-else-if="!rows.length && truncated"
      :icon="FileCode2"
      title="文件差异过大已截断"
      description="当前文件超过单次差异预览上限（256 KB / 4000 行），建议直接在新标签打开或于编辑器中查看。"
    />
    <PanelState
      v-else-if="!rows.length"
      :icon="FileCode2"
      title="无文本行差异"
    />
    <div v-else class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div v-if="truncated" class="shrink-0 border-b border-border px-3 py-1.5 text-xs text-warning">
        内容较长，仅展示前 256 KB / 4000 行差异
      </div>
      <div class="min-h-0 flex-1 overflow-auto font-mono text-xs leading-5">
        <div
          v-for="(row, index) in rows"
          :key="index"
          :class="[
            row.kind === 'hunk'
              ? 'bg-muted/60 px-3 py-1 text-muted-foreground'
              : 'grid grid-cols-[2.75rem_2.75rem_1.25rem_minmax(0,1fr)] pr-3 whitespace-pre',
            row.kind === 'add' && 'bg-[color-mix(in_oklch,var(--success)_14%,transparent)]',
            row.kind === 'del' && 'bg-[color-mix(in_oklch,var(--destructive)_14%,transparent)]',
          ]"
        >
          <template v-if="row.kind === 'hunk'">
            {{ row.text }}
          </template>
          <template v-else>
            <span class="select-none pr-2 text-right tabular-nums text-muted-foreground/70">{{ row.oldLine ?? '' }}</span>
            <span class="select-none pr-2 text-right tabular-nums text-muted-foreground/70">{{ row.newLine ?? '' }}</span>
            <span
              :class="[
                'select-none text-center font-semibold',
                row.kind === 'add' && 'text-success',
                row.kind === 'del' && 'text-destructive',
              ]"
            >
              {{ row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ' }}
            </span>
            <span v-if="rowTokens[index]">
              <CodeBlockToken v-for="(token, tIdx) in rowTokens[index]" :key="tIdx" :token="token" />
            </span>
            <span v-else class="text-foreground">{{ row.text }}</span>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>
