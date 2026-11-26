import type { Component } from 'vue';
import { Activity, Bot, GitCompareArrows, Wrench } from '@lucide/vue';

export type ContextPanel =
  | 'collaboration'
  | 'members'
  | 'review'
  | 'tools';

/**
 * 右栏收起态竖排快捷入口与深链映射：概览 / 成员 / 评审 / 工具。
 * 展开态采用浏览器式多标签页壳层（由 right-pane-tabs store 按团队独立记忆）。
 */
export const contextTabs: Array<{
  value: ContextPanel;
  label: string;
  icon: Component;
}> = [
  { value: 'collaboration', label: '概览', icon: Activity },
  { value: 'members', label: '成员', icon: Bot },
  { value: 'review', label: '评审', icon: GitCompareArrows },
  { value: 'tools', label: '工具', icon: Wrench },
];
