import type {
  DesktopApplicationStatus,
  HostCapabilitiesSummary,
  HostModelCatalog,
  HostStatus,
} from '@/shared/api/raw-types';
import {
  HOST_KINDS,
  HOST_LABELS,
  hostDisplayLabel,
  type HostKind,
} from '@/shared/models/host-labels';

export { HOST_KINDS, HOST_LABELS, hostDisplayLabel };
export type { HostKind };
export type HostAvailability = 'available' | 'needs-config' | 'unavailable';
export type CapabilityState = 'available' | 'limited' | 'needs-config' | 'unavailable';
export type RuntimeCapabilityState = 'supported' | 'limited' | 'unsupported' | 'unknown';

export interface HostRuntimeCapability {
  key: string;
  label: string;
  value: string;
  state: RuntimeCapabilityState;
  detail?: string;
}

const CLI_NAMES: Record<HostKind, string> = {
  codex: 'codex',
  claude: 'claude',
  dsh: 'dsh',
  zcode: 'zcode',
};

export interface HostCardModel {
  kind: HostKind;
  label: string;
  title: string;
  summary: string;
  availability: HostAvailability;
  stateLabel: string;
}

export interface CapabilityDetail {
  description: string;
  body: string;
}

export interface HostCapability {
  label: string;
  description: string;
  state: CapabilityState;
  /** 非可用状态才带原因；可用时留空，界面也不给「详情」入口。 */
  detail?: CapabilityDetail;
  /** 该行需要额外操作入口，目前只有 CLI 适配器支持在界面内安装。 */
  action?: 'install-cli';
}

export interface HostFact {
  label: string;
  value: string;
}

export interface HostDetailBanner {
  title: string;
  description: string;
}

export function desktopAvailability(item?: DesktopApplicationStatus): HostAvailability {
  if (!item || !item.installed || item.state === 'unavailable') return 'needs-config';
  if (item.userDisabled) return 'unavailable';
  return 'available';
}

export function availabilityLabel(state: HostAvailability): string {
  if (state === 'available') return '可用';
  if (state === 'unavailable') return '不可用';
  return '需配置';
}

export function availabilityVariant(state: HostAvailability): 'success' | 'warning' {
  return state === 'available' ? 'success' : 'warning';
}

function engineAvailable(item: DesktopApplicationStatus): boolean {
  if (item.diagnostics?.engine?.ok !== undefined) return item.diagnostics.engine.ok;
  return item.state === 'available' || item.state === 'pull-only';
}

export function desktopSummary(item?: DesktopApplicationStatus): string {
  if (!item || !item.installed) return '未检测到桌面应用';
  if (item.userDisabled) return '已停用';
  if (item.state === 'unavailable') return item.reason ?? '桌面应用检测未通过';
  if (!engineAvailable(item)) return '桌面应用已检测 · 内置引擎不可用';
  return '桌面应用已检测 · 内置引擎可用';
}

export function cliHostName(kind: HostKind): string {
  return CLI_NAMES[kind];
}

export function cliAvailability(host?: HostStatus): HostAvailability {
  if (!host || host.status === 'missing' || host.status === 'error' || host.status === 'unchecked' || host.status === 'checking') return 'needs-config';
  return 'available';
}

export function hostCardModel(kind: HostKind, item?: DesktopApplicationStatus): HostCardModel {
  const label = HOST_LABELS[kind];
  const availability = desktopAvailability(item);
  return {
    kind,
    label,
    title: `${label} 桌面应用`,
    summary: desktopSummary(item),
    availability,
    stateLabel: availabilityLabel(availability),
  };
}

export function detailBanner(item?: DesktopApplicationStatus): HostDetailBanner {
  if (!item || !item.installed) {
    return { title: '未检测到桌面应用。', description: '可重新检测或重新接入后再查看详情。' };
  }
  if (item.userDisabled) {
    return { title: '该桌面应用已停用。', description: '启用后可继续使用主控与内置执行引擎。' };
  }
  if (item.state === 'unavailable') {
    return { title: '桌面应用暂不可用。', description: item.reason ?? '请重新检测或重新接入。' };
  }
  if (item.state === 'pull-only') {
    return {
      title: '可收发任务，但当前仅支持 Pull-only；新任务由会话拉取。',
      description: item.lifecycleNote ?? '配置文件写入桌面应用后，按应用要求重启后再使用。',
    };
  }
  return {
    title: '桌面应用与内置执行引擎均已就绪，可作为主控或成员执行任务。',
    description: 'CLI 适配器状态按探测结果展示。',
  };
}

function reasonText(values: Array<string | null | undefined>): string {
  const text = values
    .filter((value): value is string => Boolean(value && value.trim()))
    .join('\n\n');
  return text || '探测未返回更多信息。';
}

export function detailCapabilities(kind: HostKind, item?: DesktopApplicationStatus, cli?: HostStatus): HostCapability[] {
  const available = item?.state === 'available';
  const pullOnly = item?.state === 'pull-only';
  const engineOk = item ? engineAvailable(item) : false;
  const cliState = cliAvailability(cli);
  const controller = item?.diagnostics?.controller;
  const engine = item?.diagnostics?.engine;

  return [
    {
      label: '桌面主控',
      description: available
        ? '当前桌面会话可创建和指挥团队。'
        : pullOnly
          ? '桌面会话可收发任务；框架不主动唤醒。'
          : '桌面主控暂不可用。',
      state: available ? 'available' : pullOnly ? 'limited' : 'unavailable',
      detail: available
        ? undefined
        : {
          description: pullOnly
            ? '桌面会话可收发任务，但框架无法主动唤醒；新任务只能由会话拉取。'
            : '桌面主控当前不可用，以下为探测结论。',
          body: reasonText([item?.reason, controller?.reason ?? controller?.detail, item?.lifecycleNote]),
        },
    },
    {
      label: '内置执行引擎',
      description: engineOk
        ? '使用内置 CLI 执行成员任务，运行在隔离目录。'
        : '内置执行引擎暂不可用。',
      state: engineOk ? 'available' : 'unavailable',
      detail: engineOk
        ? undefined
        : {
          description: '内置执行引擎当前不可用，以下为探测结论。',
          body: reasonText([engine?.reason ?? engine?.detail, item?.reason]),
        },
    },
    {
      label: 'CLI 适配器',
      description: cliState === 'available'
        ? '适配器探测显示本机 CLI 可用。'
        : '适配器探测显示本机 CLI 需配置。',
      state: cliState === 'available' ? 'available' : 'needs-config',
      action: 'install-cli',
      detail: cliState === 'available'
        ? undefined
        : {
          description: '检测运行服务的机器上能否通过适配器与宿主通信；检测不会发送模型消息。',
          body: reasonText([cli?.reason]),
        },
    },
  ];
}

export function detailFacts(item?: DesktopApplicationStatus): HostFact[] {
  if (!item) return [];
  return [
    { label: '接入', value: item.installed ? '已配置' : '未配置' },
    { label: '最近验证', value: item.verifiedAt ? '已验证' : '未验证' },
    { label: '桌面应用', value: item.bundleVersion ?? '未知版本' },
    { label: '内置引擎', value: item.engineVersion ?? '未知版本' },
  ];
}

export function capabilityLabel(state: CapabilityState): string {
  if (state === 'available') return '可用';
  if (state === 'limited') return '仅拉取';
  if (state === 'unavailable') return '不可用';
  return '需配置';
}

export function capabilityVariant(state: CapabilityState): 'success' | 'warning' {
  return state === 'available' ? 'success' : 'warning';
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

/** 集中呈现单个宿主的客观运行能力事实，仅在「宿主详情页」展示。 */
export function detailRuntimeCapabilities(
  _kind: HostKind,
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
