<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { toast } from 'vue-sonner';
import LocalService from '../LocalService.vue';
import AttachmentSettings from '../AttachmentSettings.vue';
import HelpPopover from '@/components/panel/HelpPopover.vue';
import { Switch } from '@/components/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useDispatchSettingsQuery } from '@/features/queries';
import { queryKeys } from '@/features/query-keys';
import { api } from '@/shared/api/client';
import type { DispatchSendMode } from '@/shared/api/raw-types';
import { usePreferencesStore } from '@/stores/preferences';
import HostIntegrationPanel from '../hosts/HostIntegrationPanel.vue';
import type { DesktopHostKind } from '../hosts/host-view-model';

const preferences = usePreferencesStore();
const emit = defineEmits<{ 'open-host-detail': [kind: DesktopHostKind] }>();

const queryClient = useQueryClient();
const dispatchQuery = useDispatchSettingsQuery();
const savingDispatch = ref(false);
const defaultSendMode = computed<DispatchSendMode>(
  () => dispatchQuery.data.value?.defaultSendMode ?? 'queue',
);

async function setDefaultSendMode(value: unknown) {
  if (savingDispatch.value || (value !== 'queue' && value !== 'interrupt')) return;
  if (value === defaultSendMode.value) return;
  savingDispatch.value = true;
  try {
    const next = await api.updateDispatchSettings({ defaultSendMode: value });
    queryClient.setQueryData(queryKeys.dispatchSettings, next);
    toast.success('已保存运行中发送默认行为');
  } catch (error) {
    toast.error('保存失败', { description: error instanceof Error ? error.message : String(error) });
  } finally {
    savingDispatch.value = false;
  }
}
</script>

<template>
  <HostIntegrationPanel active @open-detail="emit('open-host-detail', $event)" />

  <LocalService />

          <section class="flex flex-col gap-3">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="flex items-center gap-1"><h3 class="text-sm font-semibold">思考过程</h3><HelpPopover title="思考过程"><p>在会话和消息流中显示模型的实时思考与“宿主思考”步骤。</p></HelpPopover></div>
              </div>
              <Switch
                :model-value="preferences.showReasoning"
                class="shrink-0"
                aria-label="显示思考过程"
                @update:model-value="preferences.setShowReasoning(Boolean($event))"
              />
            </div>
          </section>

          <section class="flex flex-wrap items-center justify-between gap-3" data-testid="dispatch-send-mode-setting">
            <div class="min-w-0">
              <h3 class="text-sm font-semibold">运行中发送默认行为</h3>
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              presentation="segmented"
              :model-value="defaultSendMode"
              :disabled="savingDispatch || dispatchQuery.isPending.value"
              aria-label="运行中发送默认行为"
              @update:model-value="setDefaultSendMode"
            >
              <ToggleGroupItem value="queue" data-testid="dispatch-mode-queue">排队等待（默认）</ToggleGroupItem>
              <ToggleGroupItem value="interrupt" data-testid="dispatch-mode-interrupt">立即打断当前回合</ToggleGroupItem>
            </ToggleGroup>
          </section>

          <section class="flex flex-col gap-3">
            <AttachmentSettings />
          </section>
</template>
