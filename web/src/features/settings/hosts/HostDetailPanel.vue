<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { api } from '@/shared/api/client';
import type { DesktopApplicationStatus, DesktopInstallResult } from '@/shared/api/raw-types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CollapseReveal } from '@/components/ui/collapse-reveal';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Disclosure } from '@/components/ui/disclosure';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from '@/components/ui/item';
import { NoteBlock } from '@/components/ui/note-block';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import CodeBlock from '@/components/ai-elements/CodeBlock.vue';
import {
  cliCapability,
  cliDetailFacts,
  cliDetailState,
  desktopCapability,
  desktopDetailFacts,
  desktopDetailNotice,
  desktopDetailState,
  detailRuntimeCapabilities,
  detailStateLabel,
  detailStateVariant,
  hostDisplayLabel,
  isCliHostKind,
  runtimeCapabilityVariant,
  type CliHostKind,
  type DesktopHostKind,
  type HostCapability,
  type HostPlane,
} from './host-view-model';

const props = defineProps<{
  kind: DesktopHostKind;
  tab: HostPlane;
}>();
const emit = defineEmits<{ 'update:tab': [tab: HostPlane] }>();

const queryClient = useQueryClient();
const supportsCli = computed(() => isCliHostKind(props.kind));
const activeTab = computed<HostPlane>(() => (supportsCli.value ? props.tab : 'desktop'));
const isCliView = computed(() => supportsCli.value && activeTab.value === 'cli');
const cliKind = computed<CliHostKind>(() => (isCliHostKind(props.kind) ? props.kind : 'codex'));

const pending = ref(false);
const confirming = ref(false);
const confirmCost = ref<string | null>(null);
const failures = ref<string | null>(null);
const installResult = ref<DesktopInstallResult | null>(null);
const detailCapability = ref<HostCapability | null>(null);
const cliPending = ref(false);
const cliFailure = ref<string | null>(null);

watch(() => [props.kind, props.tab], () => {
  confirming.value = false;
  confirmCost.value = null;
  failures.value = null;
  installResult.value = null;
  detailCapability.value = null;
  cliFailure.value = null;
});

const applications = useQuery({
  queryKey: ['desktop-applications'],
  queryFn: () => api.desktopApplications(),
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const statuses = useQuery({
  queryKey: ['host-statuses'],
  queryFn: () => api.probeHosts(),
  enabled: supportsCli,
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const hostInfos = useQuery({
  queryKey: ['host-statuses-info'],
  queryFn: () => api.hostStatuses(),
  enabled: supportsCli,
  retry: false,
  staleTime: 30000,
  gcTime: 30000,
  refetchOnWindowFocus: false,
});

const catalogQuery = useQuery({
  queryKey: computed(() => ['model-catalog', cliKind.value]),
  queryFn: ({ signal }) => api.modelCatalog(false, signal, cliKind.value),
  enabled: isCliView,
  retry: false,
  staleTime: 60000,
  gcTime: 60000,
  refetchOnWindowFocus: false,
});

const application = computed(() => applications.data.value?.find(item => item.kind === props.kind));
const cli = computed(() => {
  if (!supportsCli.value) return undefined;
  const probed = statuses.data.value?.find(host => host.name === cliKind.value);
  const info = hostInfos.data.value?.find(host => host.name === cliKind.value);
  return probed || info
    ? { ...(info ?? {}), ...(probed ?? {}), capabilities: info?.capabilities ?? probed?.capabilities } as NonNullable<typeof probed>
    : undefined;
});
const hostCatalog = computed(() =>
  catalogQuery.data.value?.hosts?.find(entry => entry.host === cliKind.value && entry.ok)?.catalog,
);

const cliState = computed(() => cliDetailState(cli.value));
const desktopState = computed(() => desktopDetailState(application.value));
const desktopNotice = computed(() => desktopDetailNotice(application.value));
const cliCap = computed(() => cliCapability(cliKind.value, cli.value));
const desktopCap = computed(() => desktopCapability(application.value));
const runtimeCapabilities = computed(() => (
  isCliView.value ? detailRuntimeCapabilities(cliKind.value, cli.value, hostCatalog.value) : []
));
const cliFacts = computed(() => cliDetailFacts(cliKind.value, cli.value));
const desktopFacts = computed(() => desktopDetailFacts(application.value));

function onTabChange(next: string | number) {
  if (next === 'cli' || next === 'desktop') emit('update:tab', next);
}

function message(error: unknown) {
  const value = error instanceof Error ? error.message : String(error);
  try { return JSON.parse(value).error || value; } catch { return value; }
}

function installText(result: DesktopInstallResult) {
  return JSON.stringify(result.mcpConfig ?? {}, null, 2);
}

async function runDesktop(action: () => Promise<unknown>) {
  if (pending.value) return;
  pending.value = true;
  failures.value = null;
  try {
    await action();
    await applications.refetch();
  } catch (error) {
    failures.value = message(error);
  } finally {
    pending.value = false;
  }
}

async function detectDesktop() {
  await runDesktop(async () => {
    const detected = await api.desktopDetect();
    queryClient.setQueryData(['desktop-applications'], detected);
  });
}

async function verifyDesktop(item: DesktopApplicationStatus) {
  const confirmed = confirming.value;
  await runDesktop(async () => {
    const result = await api.desktopVerify(item.kind, confirmed);
    if (result.needsConfirmation) {
      confirmCost.value = result.cost ?? null;
      confirming.value = true;
      return;
    }
    confirming.value = false;
    confirmCost.value = null;
    if (!result.verified) failures.value = result.reason ?? '验证未通过';
  });
}

function cancelVerifyConfirmation() {
  confirming.value = false;
  confirmCost.value = null;
}

async function installDesktop(item: DesktopApplicationStatus) {
  await runDesktop(async () => {
    installResult.value = await api.desktopInstall(item.kind);
  });
}

async function disableDesktop(item: DesktopApplicationStatus) {
  cancelVerifyConfirmation();
  await runDesktop(() => api.desktopDisable(item.kind));
}

async function enableDesktop(item: DesktopApplicationStatus) {
  await runDesktop(() => api.desktopEnable(item.kind));
}

async function removeDesktop(item: DesktopApplicationStatus) {
  cancelVerifyConfirmation();
  await runDesktop(() => api.desktopRemove(item.kind));
}

async function refreshCli() {
  if (cliPending.value) return;
  cliPending.value = true;
  cliFailure.value = null;
  try {
    await Promise.all([statuses.refetch(), hostInfos.refetch(), catalogQuery.refetch()]);
  } catch (error) {
    cliFailure.value = message(error);
  } finally {
    cliPending.value = false;
  }
}

async function installCli() {
  if (cliPending.value) return;
  cliPending.value = true;
  cliFailure.value = null;
  try {
    await api.installHost(cliKind.value);
  } catch (error) {
    cliFailure.value = message(error);
  } finally {
    await Promise.all([statuses.refetch(), hostInfos.refetch()]);
    cliPending.value = false;
  }
}
</script>

<template>
  <section class="flex flex-col gap-5" :aria-label="`${hostDisplayLabel(kind)}详情`">
    <div class="min-w-0">
      <h1 class="text-2xl font-semibold tracking-tight text-foreground">{{ hostDisplayLabel(kind) }}</h1>
      <p v-if="!supportsCli" class="mt-0.5 text-xs text-muted-foreground">外部桌面主控</p>
    </div>

    <Tabs
      v-if="supportsCli"
      :model-value="activeTab"
      class="w-fit"
      @update:model-value="onTabChange"
    >
      <TabsList size="md" class="border border-border bg-muted/60">
        <TabsTrigger value="cli" data-testid="host-tab-cli" class="gap-2 px-3">
          CLI 执行引擎
          <Badge size="xs" :variant="detailStateVariant(cliState)">{{ detailStateLabel(cliState) }}</Badge>
        </TabsTrigger>
        <TabsTrigger value="desktop" data-testid="host-tab-desktop" class="gap-2 px-3">
          桌面应用
          <Badge
            size="xs"
            :variant="detailStateVariant(desktopState)"
            :class="desktopState === 'disabled' ? 'text-muted-foreground' : ''"
          >
            {{ detailStateLabel(desktopState) }}
          </Badge>
        </TabsTrigger>
      </TabsList>
    </Tabs>

    <template v-if="isCliView">
      <Alert v-if="statuses.error.value || hostInfos.error.value" variant="destructive">
        <AlertDescription>CLI 执行引擎状态读取失败，请检查服务连接。</AlertDescription>
      </Alert>

      <p v-if="statuses.isPending.value && hostInfos.isPending.value" role="status" class="text-sm text-muted-foreground">
        正在检测执行引擎…
      </p>

      <div v-else class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div class="flex flex-col gap-3">
          <h3 class="text-sm font-semibold">核心能力</h3>
          <ItemGroup class="gap-2">
            <Item variant="outline" size="sm" class="min-h-20">
              <ItemContent class="min-w-0 flex-1">
                <ItemTitle>
                  {{ cliCap.label }}
                  <Badge :variant="detailStateVariant(cliCap.state)">
                    {{ detailStateLabel(cliCap.state) }}
                  </Badge>
                </ItemTitle>
                <p class="text-xs text-muted-foreground tabular-nums">{{ cliCap.description }}</p>
                <p v-if="cliFailure" class="text-xs text-destructive">{{ cliFailure }}</p>
              </ItemContent>
              <ItemActions class="ml-auto">
                <Button
                  v-if="cli?.status === 'missing'"
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="cliPending"
                  @click="installCli"
                >
                  {{ cliPending ? '安装中…' : '安装' }}
                </Button>
                <Button
                  v-if="cliCap.state !== 'available'"
                  type="button"
                  variant="outline"
                  size="sm"
                  @click="detailCapability = cliCap"
                >
                  详情
                </Button>
              </ItemActions>
            </Item>
          </ItemGroup>

          <h3 class="mt-1 text-sm font-semibold">宿主运行能力</h3>
          <div
            class="divide-y divide-border rounded-(--component-control-radius) border border-border bg-card"
            data-testid="host-runtime-capabilities"
          >
            <div
              v-for="item in runtimeCapabilities"
              :key="item.key"
              :data-capability-key="item.key"
              class="flex items-start justify-between gap-3 px-3.5 py-2.5"
            >
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-foreground">{{ item.label }}</p>
                <p v-if="item.detail" class="mt-0.5 text-xs text-muted-foreground">{{ item.detail }}</p>
              </div>
              <Badge :variant="runtimeCapabilityVariant(item.state)" size="xs" class="shrink-0">
                {{ item.value }}
              </Badge>
            </div>
          </div>
        </div>

        <div class="flex flex-col gap-3">
          <h3 class="text-sm font-semibold">接入信息</h3>
          <Item variant="outline" size="sm" class="items-start">
            <ItemContent class="min-w-0 flex-1">
              <ItemTitle>连接事实</ItemTitle>
              <div v-for="fact in cliFacts" :key="fact.label" class="mt-2 flex items-start justify-between gap-3 text-xs">
                <span class="shrink-0 text-muted-foreground">{{ fact.label }}</span>
                <span class="min-w-0 break-all text-right tabular-nums">{{ fact.value }}</span>
              </div>
            </ItemContent>
          </Item>

          <Item variant="outline" size="sm" class="items-start">
            <ItemContent class="min-w-0 flex-1">
              <ItemTitle>可用操作</ItemTitle>
              <div class="mt-3 flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" :disabled="cliPending" @click="refreshCli">
                  {{ cliPending ? '检测中…' : '重新检测' }}
                </Button>
                <Button
                  v-if="cli?.status === 'missing'"
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="cliPending"
                  @click="installCli"
                >
                  {{ cliPending ? '安装中…' : '安装' }}
                </Button>
              </div>
            </ItemContent>
          </Item>
        </div>
      </div>
    </template>

    <template v-else>
      <Alert v-if="applications.error.value" variant="destructive">
        <AlertDescription>桌面应用状态读取失败，请检查服务连接。</AlertDescription>
      </Alert>

      <p v-if="applications.isPending.value" role="status" class="text-sm text-muted-foreground">正在读取桌面应用状态…</p>

      <Empty v-if="applications.isSuccess.value && !application">
        <EmptyHeader>
          <EmptyTitle>未检测到该桌面主控</EmptyTitle>
          <EmptyDescription>可重新检测后再查看。</EmptyDescription>
        </EmptyHeader>
        <Button type="button" variant="outline" size="sm" :disabled="pending" @click="detectDesktop">
          {{ pending ? '检测中…' : '重新检测' }}
        </Button>
      </Empty>

      <template v-if="application">
        <NoteBlock v-if="desktopNotice" class="px-4 py-3 text-xs text-muted-foreground">
          {{ desktopNotice }}
        </NoteBlock>

        <div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div class="flex flex-col gap-3">
            <h3 class="text-sm font-semibold">主控能力</h3>
            <ItemGroup class="gap-2">
              <Item variant="outline" size="sm" class="min-h-20">
                <ItemContent class="min-w-0 flex-1">
                  <ItemTitle>
                    {{ desktopCap.label }}
                    <Badge
                      :variant="detailStateVariant(desktopCap.state)"
                      :class="desktopCap.state === 'disabled' ? 'text-muted-foreground' : ''"
                    >
                      {{ detailStateLabel(desktopCap.state) }}
                    </Badge>
                  </ItemTitle>
                  <p class="text-xs text-muted-foreground">{{ desktopCap.description }}</p>
                </ItemContent>
                <ItemActions class="ml-auto">
                  <Button
                    v-if="desktopCap.state !== 'available'"
                    type="button"
                    variant="outline"
                    size="sm"
                    @click="detailCapability = desktopCap"
                  >
                    详情
                  </Button>
                </ItemActions>
              </Item>
            </ItemGroup>
          </div>

          <div class="flex flex-col gap-3">
            <h3 class="text-sm font-semibold">接入信息</h3>
            <Item variant="outline" size="sm" class="items-start">
              <ItemContent class="min-w-0 flex-1">
                <ItemTitle>连接事实</ItemTitle>
                <div v-for="fact in desktopFacts" :key="fact.label" class="mt-2 flex items-start justify-between gap-3 text-xs">
                  <span class="shrink-0 text-muted-foreground">{{ fact.label }}</span>
                  <span class="min-w-0 break-all text-right tabular-nums">{{ fact.value }}</span>
                </div>
              </ItemContent>
            </Item>

            <Item variant="outline" size="sm" class="items-start">
              <ItemContent class="min-w-0 flex-1">
                <ItemTitle>可用操作</ItemTitle>
                <div class="mt-3 flex flex-wrap gap-2">
                  <template v-if="application.installed">
                    <Button
                      v-if="!confirming"
                      type="button"
                      variant="secondary"
                      size="sm"
                      :disabled="pending || application.userDisabled"
                      @click="verifyDesktop(application)"
                    >
                      {{ pending ? '处理中…' : '验证连接' }}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      :disabled="pending"
                      @click="installDesktop(application)"
                    >
                      {{ application.state === 'available' || application.state === 'pull-only' ? '重新接入' : '接入' }}
                    </Button>
                    <Button
                      v-if="!application.userDisabled"
                      type="button"
                      variant="outline"
                      size="sm"
                      :disabled="pending"
                      @click="disableDesktop(application)"
                    >
                      停用
                    </Button>
                    <Button
                      v-else
                      type="button"
                      variant="outline"
                      size="sm"
                      :disabled="pending"
                      @click="enableDesktop(application)"
                    >
                      启用
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      class="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      :disabled="pending"
                      @click="removeDesktop(application)"
                    >
                      移除登记
                    </Button>
                  </template>
                  <Button
                    v-else
                    type="button"
                    variant="outline"
                    size="sm"
                    :disabled="pending"
                    @click="detectDesktop"
                  >
                    {{ pending ? '检测中…' : '重新检测' }}
                  </Button>
                </div>

                <CollapseReveal :show="confirming">
                  <div class="pt-3">
                    <NoteBlock class="p-3 text-xs">
                      <p class="text-muted-foreground">
                        {{ confirmCost || '验证会检查桌面主控 MCP 接入能力（部分宿主需发起一次短会话，可能消耗少量额度）。' }}
                      </p>
                      <div class="mt-2.5 flex flex-wrap gap-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          :disabled="pending"
                          @click="verifyDesktop(application)"
                        >
                          确认并验证
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          :disabled="pending"
                          @click="cancelVerifyConfirmation"
                        >
                          取消
                        </Button>
                      </div>
                    </NoteBlock>
                  </div>
                </CollapseReveal>

                <Alert v-if="failures" class="mt-3" variant="destructive">
                  <AlertDescription>{{ failures }}</AlertDescription>
                </Alert>

                <CollapseReveal :show="Boolean(installResult)">
                  <div class="pt-3">
                    <NoteBlock class="flex flex-col gap-1.5 p-3 text-xs text-muted-foreground">
                      <p v-if="installResult?.nextStep" class="text-foreground">{{ installResult.nextStep }}</p>
                      <p v-if="installResult?.configPath">已写入：<code>{{ installResult.configPath }}</code></p>
                      <p v-if="installResult?.backupPath">配置备份：<code>{{ installResult.backupPath }}</code></p>
                      <ul v-if="installResult?.limitations?.length" class="list-disc space-y-1 pl-4">
                        <li v-for="item in installResult.limitations" :key="item">{{ item }}</li>
                      </ul>
                      <Disclosure v-if="installResult?.manual && installResult?.mcpConfig">
                        <template #summary>粘贴到桌面应用 Profile 的 MCP 配置</template>
                        <CodeBlock :code="installText(installResult)" language="json" max-height="16rem" class="mt-2" />
                      </Disclosure>
                    </NoteBlock>
                  </div>
                </CollapseReveal>
              </ItemContent>
            </Item>
          </div>
        </div>
      </template>
    </template>

    <Dialog :open="detailCapability !== null" @update:open="(next) => { if (!next) detailCapability = null; }">
      <DialogContent class="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {{ detailCapability ? `${detailCapability.label} · ${detailStateLabel(detailCapability.state)}` : '' }}
          </DialogTitle>
          <DialogDescription>{{ detailCapability?.detail?.description }}</DialogDescription>
        </DialogHeader>
        <NoteBlock as="pre" class="max-h-[50vh] overflow-auto whitespace-pre-wrap break-words p-3 text-xs text-muted-foreground">{{ detailCapability?.detail?.body }}</NoteBlock>
        <DialogFooter>
          <Button type="button" variant="outline" @click="detailCapability = null">关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>
