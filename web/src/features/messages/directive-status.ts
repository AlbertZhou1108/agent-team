import type { TeamDirectiveReceipt } from '@/shared/api/raw-types';

/** 回执的视觉语气。只有 danger 用红：红是"需要你动手"的信号，用滥就不值钱。 */
export type ReceiptTone = 'neutral' | 'success' | 'warning' | 'info' | 'danger';

/** 气泡左侧单一状态位的展示形态：正常/编辑留空、排队纯转圈、异常才显示文字 Tag。 */
export type ReceiptDisplay = 'hidden' | 'spinner' | 'tag';

export interface DirectiveStatus {
  display: ReceiptDisplay;
  label: string;
  tone: ReceiptTone;
  /** 可点：能打开投递详情弹窗。 */
  interactive: boolean;
}

/**
 * 气泡左侧状态位 6 态收敛映射：
 * - delivered（无报错）与 editing（Edit Hold）：留空不显示
 * - queued：仅转圈 Loading 图标（无文字 Tag）
 * - delivered + error：「运行异常」可点标签（--warning）
 * - failed：「投递失败」可点标签（--destructive）
 * - unknown：「待核实」可点标签（--info）
 */
export function directiveStatus(
  receipt: TeamDirectiveReceipt,
  options: { editing?: boolean } = {},
): DirectiveStatus {
  if (options.editing) {
    return { display: 'hidden', label: '', tone: 'neutral', interactive: false };
  }
  switch (receipt.status) {
    case 'queued':
      return { display: 'spinner', label: '排队中', tone: 'neutral', interactive: false };
    case 'delivered':
      return receipt.error
        ? { display: 'tag', label: '运行异常', tone: 'warning', interactive: true }
        : { display: 'hidden', label: '', tone: 'success', interactive: false };
    case 'failed':
      return { display: 'tag', label: '投递失败', tone: 'danger', interactive: true };
    default:
      return { display: 'tag', label: '待核实', tone: 'info', interactive: true };
  }
}
