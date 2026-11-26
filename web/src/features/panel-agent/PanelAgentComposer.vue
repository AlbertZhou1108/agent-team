<script setup lang="ts">
import { Settings2, ShieldCheck } from '@lucide/vue';
import MessageComposer from '@/components/ai-elements/MessageComposer.vue';
import { panelAccessOption, panelAccessOptions } from './access';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu';
import type { PanelAccess } from './types';
import { InputGroupButton } from '@/components/ui/input-group';
import type { PanelAgent } from '@/shared/api/raw-types';
import PanelAgentModelSelector from './PanelAgentModelSelector.vue';
import type { AvailableHost, PanelAgentForm } from './types';
import type { ComposerAttachment } from '@/components/ai-elements/MessageComposer.vue';
const props = defineProps<{
  agent: PanelAgent;
  sending: boolean;
  running?: boolean;
  queueLocked?: boolean;
  stopping: boolean;
  hosts: AvailableHost[];
  catalogLoading: boolean;
  modelSaving: boolean;
  /** 输入框附件草稿;来自 Panel Agent store 的内存态。 */
  attachments?: ComposerAttachment[];
}>();
const draft = defineModel<string>({ required: true });
const form = defineModel<PanelAgentForm>('form', { required: true });
const emit = defineEmits<{
  submit: [];
  stop: [];
  edit: [];
  updateModel: [form: PanelAgentForm];
  attach: [files: File[]];
  removeAttachment: [localId: string];
}>();
</script>
<template>
  <!-- 运行中的停止入口由发送按钮承担,面板这里只提供配置类控件。 -->
  <MessageComposer
    v-model="draft"
    :sending="sending"
    :running="Boolean(running)"
    :queue-locked="Boolean(queueLocked)"
    :stoppable="true"
    :stopping="stopping"
    label="Panel Agent 消息"
    placeholder="询问团队状态，或让 Panel Agent 准备一个新团队…"
    :attachments="props.attachments"
    @attach="emit('attach', $event)" @remove-attachment="emit('removeAttachment', $event)"
    @submit="emit('submit')" @stop="emit('stop')">
    <template #controls>
      <PanelAgentModelSelector v-model:form="form" :hosts="hosts" size="sm"
        :disabled="sending || Boolean(running) || catalogLoading || modelSaving" @change="emit('updateModel', $event)" />
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <InputGroupButton size="sm" variant="ghost" :disabled="sending || Boolean(running) || modelSaving"
            :aria-label="`访问级别：${panelAccessOption(agent.access).label}`"
            :title="`访问级别：${panelAccessOption(agent.access).label}`">
            <ShieldCheck />{{ panelAccessOption(agent.access).label }}
          </InputGroupButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuRadioGroup :model-value="agent.access ?? 'read-only'" @update:model-value="emit('updateModel', { ...form, access: $event as PanelAccess })">
            <DropdownMenuRadioItem v-for="option in panelAccessOptions" :key="option.value" :value="option.value"
              class="pl-2 data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground"
              :disabled="option.value !== 'read-only' && !agent.workspace" :title="option.description">
              <template #indicator-icon><span /></template>
              {{ option.label }}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <p v-if="!agent.workspace" class="max-w-64 px-2 py-1 text-xs text-muted-foreground">设置私人工作区后可启用写入权限。</p>
        </DropdownMenuContent>
      </DropdownMenu>
      <InputGroupButton size="icon-sm" variant="ghost" :disabled="sending || Boolean(running) || modelSaving"
        aria-label="Panel Agent 设置" title="Panel Agent 设置" @click="emit('edit')"><Settings2 /></InputGroupButton>
    </template>
  </MessageComposer>
</template>
