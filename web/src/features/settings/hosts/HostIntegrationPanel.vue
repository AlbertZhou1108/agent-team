<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { RefreshCw } from '@lucide/vue';
import type { HostStatus } from '@/shared/api/raw-types';
import { api } from '@/shared/api/client';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import HelpPopover from '@/components/panel/HelpPopover.vue';
import {
  DESKTOP_HOST_KINDS,
  listStateVariant,
  unifiedHostCardModel,
  type DesktopHostKind,
} from './host-view-model';

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ 'open-detail': [kind: DesktopHostKind] }>();

const queryClient = useQueryClient();
const detectingDesktop = ref(false);
const desktopDetectError = ref<string | null>(null);

const statuses = useQuery({
  queryKey: ['host-statuses'],
  queryFn: () => api.probeHosts(),
  enabled: computed(() => props.active),
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const hostInfos = useQuery({
  queryKey: ['host-statuses-info'],
  queryFn: () => api.hostStatuses(),
  enabled: computed(() => props.active),
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const applications = useQuery({
  queryKey: ['desktop-applications'],
  queryFn: () => api.desktopApplications(),
  enabled: computed(() => props.active),
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const cards = computed(() => DESKTOP_HOST_KINDS.map((kind) => {
  const probed = statuses.data.value?.find(host => host.name === kind);
  const info = hostInfos.data.value?.find(host => host.name === kind);
  const cli: HostStatus | undefined = probed || info
    ? {
        ...(info ?? {}),
        ...(probed ?? {}),
        name: kind,
        status: probed?.status ?? info?.status ?? 'unchecked',
        capabilities: info?.capabilities ?? probed?.capabilities,
      }
    : undefined;
  const desktop = applications.data.value?.find(item => item.kind === kind);
  return unifiedHostCardModel(kind, cli, desktop);
}));

const refreshing = computed(() =>
  detectingDesktop.value
  || statuses.isFetching.value
  || hostInfos.isFetching.value
  || applications.isFetching.value,
);

async function detectDesktop() {
  if (detectingDesktop.value) return;
  detectingDesktop.value = true;
  desktopDetectError.value = null;
  try {
    const detected = await api.desktopDetect();
    queryClient.setQueryData(['desktop-applications'], detected);
  } catch (error) {
    desktopDetectError.value = error instanceof Error ? error.message : String(error);
  } finally {
    detectingDesktop.value = false;
  }
}

async function refreshAll() {
  await Promise.all([
    statuses.refetch(),
    hostInfos.refetch(),
    detectDesktop(),
  ]);
}
</script>

<template>
  <section class="flex flex-col gap-3" aria-labelledby="host-integration-title" data-testid="host-integration-section">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-1">
        <h3 id="host-integration-title" class="text-sm font-semibold">宿主集成</h3>
        <HelpPopover title="宿主集成">
          <p>按品牌统一查看各宿主的 CLI 执行端与外部桌面主控状态；进入详情后可分平面配置与检测。</p>
        </HelpPopover>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        :disabled="refreshing"
        :aria-label="refreshing ? '正在检测' : '重新检测'"
        @click="refreshAll"
      >
        <RefreshCw :class="refreshing ? 'animate-spin' : ''" />
        {{ refreshing ? '检测中…' : '重新检测' }}
      </Button>
    </div>

    <Alert v-if="statuses.error.value || hostInfos.error.value || applications.error.value || desktopDetectError" variant="destructive">
      <AlertDescription>{{ desktopDetectError || '宿主状态读取失败，请检查服务连接。' }}</AlertDescription>
    </Alert>

    <div
      class="divide-y divide-border overflow-hidden rounded-(--component-control-radius) border border-border bg-card"
      data-testid="host-ledger"
    >
      <div
        v-for="card in cards"
        :key="card.kind"
        :data-host-kind="card.kind"
        class="flex items-center justify-between gap-4 px-4 py-3.5 transition-colors hover:bg-accent/25"
      >
        <div class="min-w-0 flex-1">
          <p class="text-sm font-medium text-foreground">{{ card.title }}</p>
          <p v-if="card.summary" class="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
            {{ card.summary }}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-3">
          <Badge
            :variant="listStateVariant(card.listState)"
            :class="card.listState === 'disabled' ? 'text-muted-foreground' : ''"
          >
            {{ card.stateLabel }}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            @click="emit('open-detail', card.kind)"
          >
            查看详情
          </Button>
        </div>
      </div>
    </div>
  </section>
</template>
