import type {
  DesktopApplicationStatus,
  HostCapabilitiesSummary,
  HostModelCatalog,
  HostStatus,
} from '@/shared/api/raw-types';
import {
  CLI_HOST_KINDS,
  DESKTOP_HOST_KINDS,
  DESKTOP_LABELS,
  HOST_KINDS,
  HOST_LABELS,
  hostDisplayLabel,
  type CliHostKind,
  type DesktopHostKind,
  type HostKind,
} from '@/shared/models/host-labels';

export {
  CLI_HOST_KINDS,
  DESKTOP_HOST_KINDS,
  DESKTOP_LABELS,
  HOST_KINDS,
  HOST_LABELS,
  hostDisplayLabel,
};
export type { CliHostKind, DesktopHostKind, HostKind };

export type HostPlane = 'cli' | 'desktop';

export interface HostDetailTarget {
  kind: DesktopHostKind;
  tab: HostPlane;
  supportsCli: boolean;
}

/** 列表页粗粒度三档：可用 / 不可用 / 已停用。 */
export type HostListState = 'available' | 'unavailable' | 'disabled';
/** 详情页细粒度五态：可用 / 仅拉取 / 需配置 / 不可用 / 已停用。 */
export type HostDetailState = 'available' | 'pull-only' | 'needs-config' | 'unavailable' | 'disabled';
export type BadgeTone = 'success' | 'warning' | 'secondary' | 'outline';
export type RuntimeCapabilityState = 'supported' | 'limited' | 'unsupported' | 'unknown';

export interface HostRuntimeCapability {
  key: string;
  label: string;
  value: string;
  state: RuntimeCapabilityState;
  detail?: string;
}

export interface UnifiedHostCardModel {
  kind: DesktopHostKind;
  title: string;
  summary: string | null;
  listState: HostListState;
  stateLabel: string;
  supportsCli: boolean;
}

export interface CapabilityDetail {
  description: string;
  body: string;
}

export interface HostCapability {
  label: string;
  description: string;
  state: HostDetailState;
  /** 仅非可用状态附带弹窗详情；可用态不渲染「详情」按钮。 */
  detail?: CapabilityDetail;
  /** 仅 CLI 适配器支持就地自动安装。 */
  action?: 'install-cli';
}

export interface HostFact {
  label: string;
  value: string;
}

const LIST_STATE_META: Record<HostListState, { label: string; variant: BadgeTone }> = {
  available: { label: '可用', variant: 'success' },
  unavailable: { label: '不可用', variant: 'secondary' },
  disabled: { label: '已停用', variant: 'outline' },
};

const DETAIL_STATE_META: Record<HostDetailState, { label: string; variant: BadgeTone }> = {
  available: { label: '可用', variant: 'success' },
  'pull-only': { label: '仅拉取', variant: 'warning' },
  'needs-config': { label: '需配置', variant: 'warning' },
  unavailable: { label: '不可用', variant: 'secondary' },
  disabled: { label: '已停用', variant: 'outline' },
};

function queryString(raw: unknown): string {
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : '';
  return typeof raw === 'string' ? raw : '';
}

export function isCliHostKind(value: string): value is CliHostKind {
  return (CLI_HOST_KINDS as string[]).includes(value);
}

export function isDesktopHostKind(value: string): value is DesktopHostKind {
  return (DESKTOP_HOST_KINDS as string[]).includes(value);
}

/** 规范化详情路由 `?host=<kind>&tab=cli|desktop`（兼容旧 `plane=`），双平面默认 `cli`，仅桌面宿主强制 `desktop`。 */
export function normalizeHostDetailTarget(
  rawHost: unknown,
  rawTab?: unknown,
  rawPlane?: unknown,
): HostDetailTarget | null {
  const host = queryString(rawHost);
  if (!isDesktopHostKind(host)) return null;
  const supportsCli = isCliHostKind(host);
  if (!supportsCli) {
    return { kind: host, tab: 'desktop', supportsCli: false };
  }
  const requested = queryString(rawTab) || queryString(rawPlane);
  return {
    kind: host,
    tab: requested === 'desktop' ? 'desktop' : 'cli',
    supportsCli: true,
  };
}

export function listStateLabel(state: HostListState): string {
  return LIST_STATE_META[state].label;
}

export function listStateVariant(state: HostListState): BadgeTone {
  return LIST_STATE_META[state].variant;
}

export function detailStateLabel(state: HostDetailState): string {
  return DETAIL_STATE_META[state].label;
}

export function detailStateVariant(state: HostDetailState): BadgeTone {
  return DETAIL_STATE_META[state].variant;
}

function formatCliVersion(version?: string): string {
  const trimmed = version?.trim() ?? '';
  if (!trimmed) return '';
  return /^\d/.test(trimmed) ? `v${trimmed}` : trimmed;
}

function reasonText(values: Array<string | null | undefined>): string {
  const text = values
    .filter((value): value is string => Boolean(value && value.trim()))
    .join('\n\n');
  return text || '探测未返回更多信息。';
}

export function cliDetailState(host?: HostStatus): HostDetailState {
  return host?.status === 'available' ? 'available' : 'unavailable';
}

export function cliListState(host?: HostStatus): HostListState {
  return cliDetailState(host) === 'available' ? 'available' : 'unavailable';
}

export function cliSummary(host?: HostStatus): string {
  if (!host || host.status === 'unchecked' || host.status === 'checking') return '检测中';
  if (host.status === 'available') return formatCliVersion(host.version) || '已就绪';
  if (host.status === 'missing') return '未安装';
  return host.reason?.trim() || '检测失败';
}

export function cliCapability(kind: CliHostKind, host?: HostStatus): HostCapability {
  const state = cliDetailState(host);
  return {
    label: 'CLI 适配器',
    description: cliSummary(host),
    state,
    action: 'install-cli',
    detail: state === 'available'
      ? undefined
      : {
          description: `${hostDisplayLabel(kind)} CLI 适配器探测结论`,
          body: reasonText([host?.reason]),
        },
  };
}

export function cliDetailFacts(kind: CliHostKind, host?: HostStatus): HostFact[] {
  const state = cliDetailState(host);
  const formatted = formatCliVersion(host?.version);
  return [
    { label: '宿主', value: kind },
    { label: '状态', value: detailStateLabel(state) },
    { label: '版本', value: formatted || '未检测到' },
  ];
}

export function desktopDetailState(item?: DesktopApplicationStatus): HostDetailState {
  if (!item || !item.installed) return 'unavailable';
  if (item.userDisabled) return 'disabled';
  if (item.state === 'available') return 'available';
  if (item.state === 'pull-only') return 'pull-only';
  if (
    item.diagnostics?.controller?.ok === false
    || item.diagnostics?.timedOut === true
    || item.diagnostics?.summary?.includes('未检测')
  ) {
    return 'unavailable';
  }
  return 'needs-config';
}

export function desktopListState(item?: DesktopApplicationStatus): HostListState {
  const state = desktopDetailState(item);
  if (state === 'disabled') return 'disabled';
  if (state === 'unavailable') return 'unavailable';
  return 'available';
}

/** 聚合两平面的粗粒度 3 档列表状态：任一平面可用即「可用」；整体不可用且桌面被停用为「已停用」；其余「不可用」。 */
export function unifiedListState(
  kind: DesktopHostKind,
  cli?: HostStatus,
  desktop?: DesktopApplicationStatus,
): HostListState {
  const cliOk = isCliHostKind(kind) && cliListState(cli) === 'available';
  const desktopState = desktopListState(desktop);
  if (cliOk || desktopState === 'available') return 'available';
  if (desktopState === 'disabled') return 'disabled';
  return 'unavailable';
}

/** 列表行副标题：仅展示已检测到的版本号（`CLI <ver>` / `桌面端 <ver>`，` / ` 分隔），未检测到时省略。 */
export function unifiedVersionSummary(
  kind: DesktopHostKind,
  cli?: HostStatus,
  desktop?: DesktopApplicationStatus,
): string | null {
  const parts: string[] = [];
  if (isCliHostKind(kind) && cli?.status === 'available') {
    const cliVersion = formatCliVersion(cli.version);
    if (cliVersion) parts.push(`CLI ${cliVersion}`);
  }
  if (desktop?.installed) {
    const deskVersion = desktop.bundleVersion?.trim();
    if (deskVersion) parts.push(`桌面端 ${deskVersion}`);
  }
  return parts.length ? parts.join(' / ') : null;
}

export function unifiedHostCardModel(
  kind: DesktopHostKind,
  cli?: HostStatus,
  desktop?: DesktopApplicationStatus,
): UnifiedHostCardModel {
  const listState = unifiedListState(kind, cli, desktop);
  return {
    kind,
    title: hostDisplayLabel(kind),
    summary: unifiedVersionSummary(kind, cli, desktop),
    listState,
    stateLabel: listStateLabel(listState),
    supportsCli: isCliHostKind(kind),
  };
}

/** 仅在非健康可用态返回一行紧凑提示；健康可用态返回 null，不在页首堆砌说明。 */
export function desktopDetailNotice(item?: DesktopApplicationStatus): string | null {
  const state = desktopDetailState(item);
  if (state === 'available') return null;
  if (state === 'pull-only') return item?.lifecycleNote?.trim() || '仅拉取 · 新任务由桌面会话主动拉取';
  if (state === 'needs-config') return '已检测到桌面应用，接入并验证连接后可作为外部主控使用。';
  if (state === 'disabled') return item?.reason?.trim() || '已手动停用，启用后可恢复主控接入。';
  return item?.installed
    ? (item.reason?.trim() || '连接校验未通过，请查看详情或重新接入。')
    : '未检测到应用安装，可点击「重新检测」扫描本机应用。';
}

export function desktopCapability(item?: DesktopApplicationStatus): HostCapability {
  const state = desktopDetailState(item);
  const controller = item?.diagnostics?.controller;
  const descriptionMap: Record<HostDetailState, string> = {
    available: '主动唤醒',
    'pull-only': '仅拉取 · 由桌面会话拉取任务',
    'needs-config': '待接入或验证',
    disabled: '已手动停用',
    unavailable: item?.installed ? '连接校验未通过' : '未检测到桌面应用',
  };
  return {
    label: '桌面主控',
    description: descriptionMap[state],
    state,
    detail: state === 'available'
      ? undefined
      : {
          description: state === 'pull-only'
            ? '桌面会话可收发任务，框架不主动唤醒；新任务由会话拉取。'
            : '外部桌面主控当前状态说明',
          body: reasonText([item?.reason, controller?.reason ?? controller?.detail, item?.lifecycleNote]),
        },
  };
}

export function desktopDetailFacts(item?: DesktopApplicationStatus): HostFact[] {
  if (!item || !item.installed) {
    return [
      { label: '接入', value: '未检测到' },
      { label: '验证', value: '未验证' },
      { label: '版本', value: '未知' },
      { label: '路径', value: '未检测到' },
    ];
  }
  const connected = item.state === 'available' || item.state === 'pull-only';
  return [
    { label: '接入', value: connected ? '已接入' : '待配置' },
    { label: '验证', value: item.verifiedAt ? '已验证' : '未验证' },
    { label: '版本', value: item.bundleVersion ?? '未知' },
    { label: '路径', value: item.installPath ?? '未检测到' },
  ];
}

export function runtimeCapabilityVariant(
  state: RuntimeCapabilityState,
): 'success' | 'warning' | 'secondary' | 'outline' {
  if (state === 'supported') return 'success';
  if (state === 'limited') return 'warning';
  if (state === 'unsupported') return 'secondary';
  return 'outline';
}

export function hostSupportsToolApproval(
  source?: HostCapabilitiesSummary | { capabilities?: HostCapabilitiesSummary | null } | null,
): boolean {
  if (!source || typeof source !== 'object') return false;
  const caps = 'toolApprovalSupported' in source ? source : source.capabilities;
  return Boolean(caps?.toolApprovalSupported);
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/** 集中呈现单个 CLI 执行宿主的客观运行能力事实，仅在 CLI 详情页展示。 */
export function detailRuntimeCapabilities(
  _kind: CliHostKind,
  cli?: HostStatus,
  catalog?: HostModelCatalog,
): HostRuntimeCapability[] {
  const models = catalog?.models ?? [];
  const modalitySets = models
    .map((model) => model.inputModalities)
    .filter((list): list is string[] => Array.isArray(list) && list.length > 0);
  const supportsImage = modalitySets.some((list) => list.includes('image'));
  const modalityCapability: HostRuntimeCapability = !modalitySets.length
    ? { key: 'modalities', label: '多模态输入', value: '未同步', state: 'unknown', detail: '模型目录未返回输入模态声明。' }
    : supportsImage
      ? { key: 'modalities', label: '多模态输入', value: '支持图片', state: 'supported', detail: '支持文本与图片输入附件。' }
      : { key: 'modalities', label: '多模态输入', value: '仅文本', state: 'unsupported', detail: '当前目录模型仅声明纯文本输入。' };

  const maxContext = models.reduce<number | null>((max, model) => {
    if (typeof model.contextWindow !== 'number' || model.contextWindow <= 0) return max;
    return max === null ? model.contextWindow : Math.max(max, model.contextWindow);
  }, null);
  const contextCapability: HostRuntimeCapability = maxContext
    ? { key: 'context', label: '上下文窗口上限', value: formatContextWindow(maxContext), state: 'supported', detail: `当前可用模型最高约 ${maxContext.toLocaleString('en-US')} tokens。` }
    : { key: 'context', label: '上下文窗口上限', value: '未同步', state: 'unknown', detail: '模型目录未提供上下文长度字段。' };

  const efforts = new Set<string>(catalog?.reasoningEfforts?.map((item) => item.id) ?? []);
  for (const model of models) {
    for (const effort of model.reasoningEfforts ?? []) efforts.add(effort.id);
  }
  const reasoningCapability: HostRuntimeCapability = efforts.size
    ? { key: 'reasoning', label: '原生推理档位', value: `${efforts.size} 档可用`, state: 'supported', detail: `支持 ${[...efforts].join(' / ')}。` }
    : { key: 'reasoning', label: '原生推理档位', value: '按模型默认', state: 'limited', detail: '由宿主默认推理配置决定，未额外暴露调节档位。' };

  const caps = cli?.capabilities;
  const browserCapability: HostRuntimeCapability = caps?.browserMode === 'native'
    ? { key: 'browser', label: '内置浏览器', value: '原生支持', state: 'supported', detail: caps.browserDetail ?? '按成员/团队权限启用原生浏览器与 Computer Use。' }
    : caps?.browserMode === 'mcp'
      ? { key: 'browser', label: '内置浏览器', value: '依赖 MCP', state: 'limited', detail: caps.browserDetail ?? '需宿主挂载可用浏览器 MCP 后才生效。' }
      : caps?.browserMode === 'unsupported'
        ? { key: 'browser', label: '内置浏览器', value: '不支持', state: 'unsupported', detail: caps.browserDetail ?? '当前宿主不支持浏览器/Computer Use 工具。' }
        : { key: 'browser', label: '内置浏览器', value: '未同步', state: 'unknown', detail: '宿主浏览器能力尚未同步。' };

  const worktreeCapability: HostRuntimeCapability = caps?.worktreeSupported === true
    ? { key: 'worktree', label: 'Worktree 隔离支持', value: '支持', state: 'supported', detail: caps.worktreeDetail ?? '支持按成员创建受管独立 Git worktree 与检查点回滚。' }
    : caps?.worktreeSupported === false
      ? { key: 'worktree', label: 'Worktree 隔离支持', value: '不支持', state: 'unsupported', detail: caps.worktreeDetail ?? '当前宿主不支持独立 Git worktree 隔离。' }
      : { key: 'worktree', label: 'Worktree 隔离支持', value: '未同步', state: 'unknown', detail: '宿主 Worktree 隔离能力尚未同步。' };

  const approvalCapability: HostRuntimeCapability = typeof caps?.toolApprovalSupported === 'boolean'
    ? caps.toolApprovalSupported
      ? { key: 'tool_approval', label: '运行时高危工具审批', value: '支持', state: 'supported', detail: caps.toolApprovalDetail ?? '支持运行时高危工具审批。' }
      : { key: 'tool_approval', label: '运行时高危工具审批', value: '不支持', state: 'unsupported', detail: caps.toolApprovalReason ?? caps.toolApprovalDetail ?? '该宿主依赖静态执行策略，不支持运行时逐次工具审批。' }
    : { key: 'tool_approval', label: '运行时高危工具审批', value: '未同步', state: 'unknown', detail: '宿主审批能力尚未同步。' };

  return [
    modalityCapability,
    contextCapability,
    reasoningCapability,
    browserCapability,
    worktreeCapability,
    approvalCapability,
  ];
}
