<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue';
import ComposerSnippets from '@/features/messages/ComposerSnippets.vue';
import { referenceContext, referenceText } from '@/features/messages/references';
import { Button } from '@/components/ui/button';
import { createComposerActions } from './composer-actions';
import { ArrowUp, ChevronDown, ChevronUp, FileText, LoaderCircle, Paperclip, Square, X } from '@lucide/vue';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupTextarea,
} from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { ATTACHMENT_ACCEPT } from '@/shared/attachment-types';
import { useUiStore } from '@/stores/ui';
export type ComposerAttachmentStatus = 'uploading' | 'ready' | 'failed';

export type ComposerAttachment = {
  localId: string;
  name: string;
  size: number;
  status: ComposerAttachmentStatus;
  error?: string;
};

export type ComposerMention = { id: string; name: string; role?: string };

const props = withDefaults(defineProps<{
  sending: boolean;
  /** 对应会话有回合运行中时可显示纯图标停止按钮。 */
  running?: boolean;
  /** 单条排队锁：存在 1 条待投递指令时禁用发送与快捷键。 */
  queueLocked?: boolean;
  disabled?: boolean;
  placeholder?: string;
  label?: string;
  /** 发送按钮在运行中转为停止按钮;不支持停止的宿主保持加载态。 */
  stoppable?: boolean;
  stopping?: boolean;
  /** 附件草稿列表;提供时展示回形针、拖入区域与附件条。 */
  attachments?: ComposerAttachment[];
  /** 输入 @ 时可插入的成员;不提供时不启用提及补全。 */
  mentions?: ComposerMention[];
}>(), {
  running: false,
  queueLocked: false,
  disabled: false,
  placeholder: '输入消息…',
  label: '消息',
  stoppable: false,
  stopping: false,
  attachments: undefined,
  mentions: undefined,
});
const draft = defineModel<string>({ required: true });
const ui = useUiStore();
const references=inject(referenceContext,null);
const snippets=ref<{show:()=>void}|null>(null);
function composerKeydown(event:KeyboardEvent){
  if(mentionState.value){
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();moveMention(event.key==='ArrowDown'?1:-1);return;
    }
    if(event.key==='Enter'||event.key==='Tab'){
      event.preventDefault();const item=mentionState.value.items[mentionState.value.index];if(item)applyMention(item);return;
    }
    if(event.key==='Escape'){
      event.preventDefault();mentionState.value=null;return;
    }
  }
  if(event.key==='/'&&!event.isComposing&&!draft.value){event.preventDefault();snippets.value?.show();return;}
  onKeydown(event);
}
const referenceItems=computed(()=>references?.items.value??[]);
const preparedDraft=computed(()=>referenceText(referenceItems.value,draft.value));
type MentionState = { items: ComposerMention[]; index: number; start: number; end: number };
const mentionState = ref<MentionState | null>(null);
function activeInput() {
  return collapsed.value ? compactInput.value?.$el : textarea.value?.$el;
}
// 只在光标前是「行首/空白 + @ + 无空白关键词」时弹菜单;普通邮件地址或已有提及不拦截。
function updateMentions(event?: Event) {
  const target = (event?.target as HTMLInputElement | HTMLTextAreaElement | null) ?? activeInput();
  if (!target || !props.mentions?.length) { mentionState.value = null; return; }
  const caret = target.selectionStart ?? target.value.length;
  const match = /(?:^|\s)@([^\s@]*)$/.exec(target.value.slice(0, caret));
  if (!match) { mentionState.value = null; return; }
  const keyword = match[1].toLowerCase();
  const items = props.mentions
    .filter(item => item.name.toLowerCase().includes(keyword))
    .slice(0, 6);
  if (!items.length) { mentionState.value = null; return; }
  mentionState.value = {
    items,
    index: Math.min(mentionState.value?.index ?? 0, items.length - 1),
    start: caret - match[1].length - 1,
    end: caret,
  };
}
function applyMention(item: ComposerMention) {
  const state = mentionState.value;
  if (!state) return;
  const value = draft.value;
  const end = activeInput()?.selectionEnd ?? state.end;
  draft.value = value.slice(0, state.start) + `@${item.name} ` + value.slice(end);
  mentionState.value = null;
  void nextTick(() => {
    const target = activeInput();
    target?.focus();
    const caret = state.start + item.name.length + 2;
    target?.setSelectionRange(caret, caret);
  });
}
function moveMention(step: number) {
  const state = mentionState.value;
  if (!state) return;
  state.index = (state.index + step + state.items.length) % state.items.length;
}
async function insertSnippet(text:string){
  const input=collapsed.value?compactInput.value?.$el:textarea.value?.$el;
  const start=input?.selectionStart??draft.value.length;
  const end=input?.selectionEnd??start;
  draft.value=draft.value.slice(0,start)+text+draft.value.slice(end);
  await nextTick();
  const target=collapsed.value?compactInput.value?.$el:textarea.value?.$el;
  target?.focus();target?.setSelectionRange(start+text.length,start+text.length);
}
function prepareSubmit(){
  if(attachmentsBusy.value || preparedDraft.value.length>48000)return;
  draft.value=preparedDraft.value;
  if(references)references.items.value=[];
  emit('submit');
}
const resizing = ref(false);
const textarea = ref<{ $el?: HTMLTextAreaElement } | null>(null);
const compactInput = ref<{ $el?: HTMLInputElement } | null>(null);
let resize: { startY: number; startHeight: number } | undefined;
const emit = defineEmits<{ submit: []; stop: []; attach: [files: File[]]; removeAttachment: [localId: string] }>();
const { submit, onKeydown } = createComposerActions(
  () => ({
    draft: preparedDraft.value,
    sending: props.sending,
    disabled: props.disabled,
    queueLocked: props.queueLocked,
    hasAttachments: Boolean(props.attachments?.length),
  }),
  prepareSubmit,
);

// 附件上传中或失败时禁止发送;移除失败文件后即可发送剩余内容。
const attachmentsBusy = computed(() => Boolean(props.attachments?.some(item => item.status !== 'ready')));
const hasContent = computed(() => Boolean(preparedDraft.value.trim()) || Boolean(props.attachments?.length));
const effectivePlaceholder = computed(() =>
  props.queueLocked ? '已有指令排队中，可直接在上方编辑或撤回' : props.placeholder,
);
const canSubmit = computed(() => {
  if (props.queueLocked || attachmentsBusy.value) return false;
  return preparedDraft.value.length <= 48000 && hasContent.value && !props.sending && !props.disabled;
});
const showStopButton = computed(() =>
  Boolean(props.stoppable && ((props.running && (props.queueLocked || !hasContent.value)) || (props.sending && !props.queueLocked))),
);
const collapsedAttachmentCount = computed(() => props.attachments?.length ?? 0);
const canAttach = computed(() => Boolean(props.attachments));

function formatAttachmentSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

const fileInput = ref<HTMLInputElement | null>(null);
function pickFiles() {
  fileInput.value?.click();
}
function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length) emit('attach', files);
}
let dragDepth = 0;
const dragging = ref(false);
function onDragEnter(event: DragEvent) {
  if (!props.attachments || event.dataTransfer?.types?.includes('Files') === false) return;
  dragDepth += 1;
  dragging.value = true;
}
function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dragging.value = false;
}
function onDragOver(event: DragEvent) {
  if (dragging.value) event.preventDefault();
}
function onDrop(event: DragEvent) {
  dragDepth = 0;
  dragging.value = false;
  if (!props.attachments) return;
  event.preventDefault();
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) emit('attach', files);
}

// 折叠是两种输入形态的切换,不是只读预览:两种形态都能继续输入与发送。
const collapsed = computed({
  get: () => ui.composerCollapsed,
  set: (value: boolean) => {
    ui.composerCollapsed = value;
    ui.persist();
  },
});

// 禁用只限制发送,展开仍应允许:用户需要能查看自己写下的草稿。
async function expand() {
  collapsed.value = false;
  await nextTick();
  textarea.value?.$el?.focus();
}

async function collapse() {
  collapsed.value = true;
  await nextTick();
  compactInput.value?.$el?.focus();
}

function setComposerHeight(height: number) {
  ui.composerHeight = Math.round(Math.min(360, Math.max(72, height)));
}

function beginResize(event: PointerEvent) {
  if (event.button !== 0) return;
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);
  resize = { startY: event.clientY, startHeight: ui.composerHeight };
  resizing.value = true;
  event.preventDefault();
}

function moveResize(event: PointerEvent) {
  if (!resize) return;
  setComposerHeight(resize.startHeight + resize.startY - event.clientY);
}

function endResize() {
  if (!resize) return;
  resize = undefined;
  resizing.value = false;
  ui.persist();
}

function keyboardResize(event: KeyboardEvent) {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  setComposerHeight(ui.composerHeight + (event.key === 'ArrowUp' ? 16 : -16));
  ui.persist();
}
</script>

<template>
  <!-- 折叠态是仍可输入的简洁行:单行输入、发送、展开切换,不展示模型与权限等次要控件。 -->
  <form
    v-if="collapsed"
    class="agent-composer-compact content-appear relative"
    @submit.prevent="submit"
    @dragenter="onDragEnter"
    @dragleave="onDragLeave"
    @dragover="onDragOver"
    @drop="onDrop"
  >
    <div v-if="referenceItems.length" class="flex flex-wrap gap-2 pb-2" aria-label="待发送引用">
      <Button v-for="item in referenceItems" :key="item.id" type="button" variant="outline" size="sm" class="max-w-full" :title="item.text" :aria-label="`移除引用 ${item.sender} #${item.seq}`" @click="references!.items.value=referenceItems.filter(x=>x.id!==item.id)"><span class="truncate">{{item.sender}} · #{{item.seq}} · {{item.text.slice(0,60)}}</span><X /></Button>
    </div>
    <p v-if="preparedDraft.length>48000" class="text-sm text-destructive">消息和引用内容超过 48000 字符，请减少引用。</p>
    <!-- 折叠态仍显示附件数量;点它展开完整输入区管理附件。 -->
    <button
      v-if="collapsedAttachmentCount"
      type="button"
      class="mb-1 flex items-center gap-1 rounded-(--component-chip-radius) border border-dashed px-2 py-0.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-(--state-hover) focus-visible:ring-2 focus-visible:ring-ring/50"
      aria-label="展开输入区管理附件"
      @click="expand"
    >
      <Paperclip class="size-3" />
      <span class="tabular-nums">{{ collapsedAttachmentCount }} 个附件</span>
    </button>
    <InputGroup>
      <InputGroupInput
        ref="compactInput"
        v-model="draft"
        maxlength="48000"
        :placeholder="effectivePlaceholder"
        :aria-label="label"
        :disabled="disabled"
        @keydown="composerKeydown"
        @input="updateMentions"
        @keyup="updateMentions"
        @click="updateMentions"
        @blur="mentionState = null"
      />
      <InputGroupAddon align="inline-end" class="gap-1"><ComposerSnippets ref="snippets" :current-text="draft" @insert="insertSnippet" />
        <InputGroupButton
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="展开输入区"
          title="展开输入区"
          @click="expand"
        >
          <ChevronUp />
        </InputGroupButton>
        <!-- 运行中停止按钮与发送按钮共用右侧主操作位（纯图标，0ms 原地切换）。 -->
        <InputGroupButton
          v-if="showStopButton"
          type="button"
          size="icon-sm"
          variant="secondary"
          class="composer-stop-btn"
          :disabled="stopping"
          :aria-label="stopping ? '正在停止' : '停止当前回合'"
          :title="stopping ? '正在停止' : '停止当前回合'"
          @click="emit('stop')"
        >
          <LoaderCircle v-if="stopping" class="animate-spin" />
          <Square v-else class="fill-current" />
        </InputGroupButton>
        <InputGroupButton
          v-else
          type="submit"
          size="icon-sm"
          variant="default"
          :disabled="!canSubmit"
          :aria-label="sending ? '发送中' : queueLocked ? '已有指令排队中' : '发送'"
          :title="queueLocked ? '已有指令排队中，可直接在上方编辑或撤回' : undefined"
        >
          <LoaderCircle v-if="sending" class="animate-spin" />
          <ArrowUp v-else />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
    <div
      v-if="mentionState"
      data-surface="overlay"
      role="listbox"
      aria-label="成员提及"
      class="absolute bottom-full left-0 z-50 mb-1 max-h-56 w-64 overflow-y-auto border p-1 text-popover-foreground shadow-md"
    >
      <button
        v-for="(item, index) in mentionState.items"
        :key="item.id"
        type="button"
        role="option"
        :aria-selected="index === mentionState.index"
        class="flex w-full items-center gap-2 rounded-(--component-chip-radius) px-2 py-1.5 text-left text-sm outline-none"
        :class="index === mentionState.index ? 'bg-accent text-accent-foreground' : ''"
        @mousedown.prevent
        @click="applyMention(item)"
      >
        <span class="truncate">{{ item.name }}</span>
        <span v-if="item.role" class="ml-auto shrink-0 text-xs text-muted-foreground">{{ item.role }}</span>
      </button>
    </div>
    <input
      v-if="canAttach"
      ref="fileInput"
      type="file"
      class="hidden"
      multiple
      :accept="ATTACHMENT_ACCEPT"
      :aria-label="'选择附件文件'"
      @change="onFileChange"
    />
  </form>
  <form
    v-else
    :class="cn('agent-ai-composer content-appear relative', resizing && 'is-resizing', dragging && 'is-dragging')"
    :style="{ '--agent-composer-height': `${ui.composerHeight}px` }"
    @submit.prevent="submit"
    @dragenter="onDragEnter"
    @dragleave="onDragLeave"
    @dragover="onDragOver"
    @drop="onDrop"
  >
      <div
        class="agent-composer-resize-handle"
        role="separator"
        tabindex="0"
        aria-label="调整输入区高度"
        aria-orientation="horizontal"
        :aria-valuemin="72"
        :aria-valuemax="360"
        :aria-valuenow="ui.composerHeight"
        @pointerdown="beginResize"
        @pointermove="moveResize"
        @pointerup="endResize"
        @pointercancel="endResize"
        @lostpointercapture="endResize"
        @keydown="keyboardResize"
      />
      <div v-if="referenceItems.length" class="flex flex-wrap gap-2 pb-2" aria-label="待发送引用">
      <Button v-for="item in referenceItems" :key="item.id" type="button" variant="outline" size="sm" class="max-w-full" :title="item.text" :aria-label="`移除引用 ${item.sender} #${item.seq}`" @click="references!.items.value=referenceItems.filter(x=>x.id!==item.id)"><span class="truncate">{{item.sender}} · #{{item.seq}} · {{item.text.slice(0,60)}}</span><X /></Button>
    </div>
    <p v-if="preparedDraft.length>48000" class="text-sm text-destructive">消息和引用内容超过 48000 字符，请减少引用。</p>
      <!-- 附件条:每个文件显示名称、大小、上传状态与移除;键盘可操作。 -->
      <div
        v-if="attachments?.length"
        class="flex flex-wrap gap-2 pb-2"
        role="list"
        :aria-label="'待发送附件'"
      >
        <div
          v-for="attachment in attachments"
          :key="attachment.localId"
          role="listitem"
          class="flex max-w-full items-center gap-1.5 rounded-(--component-chip-radius) border px-2 py-1 text-xs"
          :class="attachment.status === 'failed' ? 'border-destructive/50 text-destructive' : ''"
        >
          <LoaderCircle v-if="attachment.status === 'uploading'" class="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          <FileText v-else class="size-3.5 shrink-0 text-muted-foreground" />
          <span class="min-w-0 max-w-48 truncate" :title="attachment.name">{{ attachment.name }}</span>
          <span class="shrink-0 text-muted-foreground">{{ formatAttachmentSize(attachment.size) }}</span>
          <span
            v-if="attachment.status === 'uploading'"
            class="shrink-0 text-muted-foreground"
          >上传中…</span>
          <span
            v-else-if="attachment.status === 'failed'"
            class="shrink-0"
            :title="attachment.error"
          >上传失败</span>
          <button
            type="button"
            class="shrink-0 rounded-(--component-chip-radius) p-0.5 transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
            :aria-label="`移除附件 ${attachment.name}`"
            :title="`移除附件 ${attachment.name}`"
            @click="emit('removeAttachment', attachment.localId)"
          >
            <X class="size-3.5" />
          </button>
        </div>
      </div>
      <InputGroup>
        <InputGroupTextarea
          ref="textarea"
          v-model="draft"
          rows="2"
          maxlength="48000"
          :placeholder="dragging ? '松开以添加附件' : effectivePlaceholder"
          :aria-label="label"
          :disabled="disabled"
          class="max-h-none min-h-20 flex-none field-sizing-fixed"
          :style="{ height: 'var(--agent-composer-height)' }"
          @keydown="composerKeydown"
          @input="updateMentions"
          @keyup="updateMentions"
          @click="updateMentions"
          @blur="mentionState = null"
        />
        <!-- 控件始终一行:窄列下由模型名截断让位,避免按钮被挤到第二行。 -->
        <InputGroupAddon align="block-end" class="flex-nowrap">
          <slot name="controls" />
          <div class="ml-auto flex flex-none items-center gap-2"><ComposerSnippets ref="snippets" :current-text="draft" @insert="insertSnippet" />
            <InputGroupButton
              v-if="canAttach"
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="添加附件"
              title="添加附件(文本文件或 PNG/JPEG 图片)"
              @click="pickFiles"
            >
              <Paperclip />
            </InputGroupButton>
            <InputGroupButton
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="收起输入区"
              title="收起输入区"
              @click="collapse"
            >
              <ChevronDown />
            </InputGroupButton>
            <!-- 运行中停止按钮与发送按钮共用右侧主操作位（纯图标，0ms 原地切换）。 -->
            <InputGroupButton
              v-if="showStopButton"
              type="button"
              size="icon-sm"
              variant="secondary"
              class="composer-stop-btn"
              :disabled="stopping"
              :aria-label="stopping ? '正在停止' : '停止当前回合'"
              :title="stopping ? '正在停止' : '停止当前回合'"
              @click="emit('stop')"
            >
              <LoaderCircle v-if="stopping" class="animate-spin" />
              <Square v-else class="fill-current" />
            </InputGroupButton>
            <InputGroupButton
              v-else
              type="submit"
              size="icon-sm"
              variant="default"
              :disabled="!canSubmit"
              :aria-label="sending ? '发送中' : queueLocked ? '已有指令排队中' : '发送'"
              :title="queueLocked ? '已有指令排队中，可直接在上方编辑或撤回' : undefined"
            >
              <LoaderCircle v-if="sending" class="animate-spin" />
              <ArrowUp v-else />
            </InputGroupButton>
          </div>
        </InputGroupAddon>
      </InputGroup>
      <div
        v-if="mentionState"
        data-surface="overlay"
        role="listbox"
        aria-label="成员提及"
        class="absolute bottom-full left-0 z-50 mb-1 max-h-56 w-64 overflow-y-auto border p-1 text-popover-foreground shadow-md"
      >
        <button
          v-for="(item, index) in mentionState.items"
          :key="item.id"
          type="button"
          role="option"
          :aria-selected="index === mentionState.index"
          class="flex w-full items-center gap-2 rounded-(--component-chip-radius) px-2 py-1.5 text-left text-sm outline-none"
          :class="index === mentionState.index ? 'bg-accent text-accent-foreground' : ''"
          @mousedown.prevent
          @click="applyMention(item)"
        >
          <span class="truncate">{{ item.name }}</span>
          <span v-if="item.role" class="ml-auto shrink-0 text-xs text-muted-foreground">{{ item.role }}</span>
        </button>
      </div>
      <input
        v-if="canAttach"
        ref="fileInput"
        type="file"
        class="hidden"
        multiple
        :accept="ATTACHMENT_ACCEPT"
        :aria-label="'选择附件文件'"
        @change="onFileChange"
      />
    </form>
</template>

<style scoped>
/* 简洁输入区:单行输入 + 操作。与展开态共用输入组件的视觉,只是高度收敛;
   内边距对齐展开态(.agent-ai-composer 的 10/14/12),避免在 px-0 的帧容器里贴边。 */
.agent-composer-compact {
  padding: 10px 16px 12px;
}

.agent-composer-compact :deep([data-slot="input-group"]) {
  height: 44px;
}

.agent-ai-composer.is-dragging :deep([data-slot="input-group"]) {
  outline: 2px dashed var(--color-ring, currentColor);
  outline-offset: 2px;
}

.agent-composer-compact :deep([data-slot="input-group-control"]) {
  height: 44px;
  padding-block: 0;
  font-size: 0.875rem;
}
</style>
