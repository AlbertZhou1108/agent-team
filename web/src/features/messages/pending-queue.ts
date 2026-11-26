import type { ToolApprovalQueueItem } from '@/shared/api/raw-types';

export interface PendingDrawerState {
  open: boolean;
  activeIndex: number;
  direction: 'next' | 'back';
  knownIds: string[];
  manuallyCollapsed: boolean;
}

export function initialPendingDrawerState(): PendingDrawerState {
  return {
    open: false,
    activeIndex: 0,
    direction: 'next',
    knownIds: [],
    manuallyCollapsed: false,
  };
}

/**
 * 统一待处理抽屉状态对账：
 * - 当出现新审批或新互动卡 ID 时自动展开（并清除手动折叠记忆）；
 * - 若条目清空则收起并归零；
 * - 若条目减少（当前项已处理或取消），自动钳制索引且保持当前方向稳定。
 */
export function reconcilePendingDrawerState(
  prev: PendingDrawerState,
  nextIds: string[],
): PendingDrawerState {
  if (!nextIds.length) {
    return initialPendingDrawerState();
  }
  const prevKnown = new Set(prev.knownIds);
  const newIds = nextIds.filter((id) => !prevKnown.has(id));
  const hasNewItem = newIds.length > 0;
  const activeId = prev.knownIds[prev.activeIndex];
  const preservedIndex = activeId ? nextIds.indexOf(activeId) : -1;
  const nextIndex = hasNewItem
    ? nextIds.indexOf(newIds[0]!)
    : preservedIndex >= 0
      ? preservedIndex
      : Math.min(prev.activeIndex, nextIds.length - 1);

  const open = hasNewItem ? true : prev.manuallyCollapsed ? false : true;
  return {
    open,
    activeIndex: Math.max(0, nextIndex),
    direction: 'next',
    knownIds: [...nextIds],
    manuallyCollapsed: hasNewItem ? false : prev.manuallyCollapsed,
  };
}

export function stepPendingDrawerIndex(
  prev: PendingDrawerState,
  count: number,
  delta: -1 | 1,
): PendingDrawerState {
  if (count <= 0) return prev;
  const nextIndex = (prev.activeIndex + delta + count) % count;
  return {
    ...prev,
    activeIndex: nextIndex,
    direction: delta < 0 ? 'back' : 'next',
  };
}

export function toolApprovalKindLabel(toolKind: string): string {
  if (toolKind === 'shell') return 'Shell 命令';
  if (toolKind === 'file_write') return '文件写入';
  return '高危操作';
}

export interface ToolApprovalPreview {
  command: string | null;
  filePath: string | null;
  code: string;
  allowSessionEligible: boolean;
  allowSessionLabel: string;
}

export function toolApprovalPreview(item: ToolApprovalQueueItem): ToolApprovalPreview {
  const command = typeof item.detail?.command === 'string' && item.detail.command.trim()
    ? item.detail.command
    : null;
  const filePath = typeof item.detail?.filePath === 'string' && item.detail.filePath.trim()
    ? item.detail.filePath
    : null;
  const diff = typeof item.detail?.diff === 'string' && item.detail.diff.trim()
    ? item.detail.diff
    : null;

  let code = '';
  if (command) {
    code = command;
  } else if (diff) {
    code = filePath ? `${filePath}\n\n${diff}` : diff;
  } else if (filePath) {
    const input = item.detail?.input;
    code = input && Object.keys(input).length
      ? `${filePath}\n${JSON.stringify(input, null, 2)}`
      : filePath;
  } else if (item.detail?.input) {
    code = JSON.stringify(item.detail.input, null, 2);
  } else {
    code = item.summary;
  }

  const allowSessionEligible = item.detail?.allowSessionEligible === true;
  return {
    command,
    filePath,
    code,
    allowSessionEligible,
    allowSessionLabel: '本会话允许同类',
  };
}
