import { defineStore } from 'pinia';

export type SingletonRightTabKind = 'overview' | 'members' | 'review' | 'tools' | 'launcher';
export type RightPaneTabKind = SingletonRightTabKind | 'file';

export interface RightPaneTab {
  id: string;
  kind: RightPaneTabKind;
  title: string;
  filePath?: string;
  memberId?: string | null;
  sourceLabel?: string | null;
}

export interface GroupTabState {
  tabs: RightPaneTab[];
  activeTabId: string | null;
}

const STORAGE_KEY = 'agent-team:right-pane-tabs:v1';

const SINGLETON_TITLES: Record<SingletonRightTabKind, string> = {
  overview: '概览',
  members: '成员',
  review: '评审',
  tools: '工具',
  launcher: '新标签页',
};

export function defaultGroupTabs(): GroupTabState {
  return {
    tabs: [
      { id: 'overview', kind: 'overview', title: SINGLETON_TITLES.overview },
      { id: 'members', kind: 'members', title: SINGLETON_TITLES.members },
    ],
    activeTabId: 'overview',
  };
}

export function fileTabId(filePath: string, memberId: string | null = null): string {
  const normalizedPath = filePath.trim().replace(/\\/g, '/');
  return `file:${memberId ?? 'workspace'}:${normalizedPath}`;
}

export function fileTabTitle(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/').replace(/#L?\d+(?:-L?\d+)?$/i, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function isValidTab(raw: unknown): raw is RightPaneTab {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<RightPaneTab>;
  if (typeof candidate.id !== 'string' || !candidate.id) return false;
  if (typeof candidate.title !== 'string' || !candidate.title) return false;
  if (!['overview', 'members', 'review', 'tools', 'launcher', 'file'].includes(String(candidate.kind))) return false;
  if (candidate.kind === 'file' && (typeof candidate.filePath !== 'string' || !candidate.filePath.trim())) return false;
  return true;
}

function loadPersisted(): Record<string, GroupTabState> {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, GroupTabState> = {};
    for (const [groupId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<GroupTabState>;
      const tabs = Array.isArray(entry.tabs) ? entry.tabs.filter(isValidTab) : [];
      const activeTabId = typeof entry.activeTabId === 'string' && tabs.some(tab => tab.id === entry.activeTabId)
        ? entry.activeTabId
        : (tabs[0]?.id ?? null);
      out[groupId] = { tabs, activeTabId };
    }
    return out;
  } catch {
    return {};
  }
}

export const useRightPaneTabsStore = defineStore('right-pane-tabs', {
  state: () => ({
    byGroup: loadPersisted() as Record<string, GroupTabState>,
  }),
  actions: {
    persist() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.byGroup));
      } catch {
        // 忽略隐私模式或配额异常
      }
    },
    ensureGroup(groupId: string): GroupTabState {
      if (!this.byGroup[groupId]) {
        this.byGroup[groupId] = defaultGroupTabs();
      }
      return this.byGroup[groupId];
    },
    setActive(groupId: string, tabId: string | null) {
      const state = this.ensureGroup(groupId);
      if (tabId === null || state.tabs.some(tab => tab.id === tabId)) {
        state.activeTabId = tabId;
        this.persist();
      }
    },
    openSingleton(groupId: string, kind: SingletonRightTabKind, options: { replaceLauncher?: boolean } = {}) {
      const state = this.ensureGroup(groupId);
      const existing = state.tabs.find(tab => tab.kind === kind);
      if (existing) {
        if (options.replaceLauncher && kind !== 'launcher') {
          state.tabs = state.tabs.filter(tab => tab.kind !== 'launcher');
        }
        state.activeTabId = existing.id;
        this.persist();
        return existing;
      }
      const nextTab: RightPaneTab = { id: kind, kind, title: SINGLETON_TITLES[kind] };
      if (options.replaceLauncher && kind !== 'launcher') {
        const launcherIndex = state.tabs.findIndex(tab => tab.kind === 'launcher');
        if (launcherIndex >= 0) state.tabs.splice(launcherIndex, 1, nextTab);
        else state.tabs.push(nextTab);
      } else {
        state.tabs.push(nextTab);
      }
      state.activeTabId = nextTab.id;
      this.persist();
      return nextTab;
    },
    openFile(
      groupId: string,
      payload: { filePath: string; memberId?: string | null; sourceLabel?: string | null; replaceLauncher?: boolean },
    ) {
      const state = this.ensureGroup(groupId);
      const normalizedPath = payload.filePath.trim();
      const memberId = payload.memberId ?? null;
      const id = fileTabId(normalizedPath, memberId);
      const existing = state.tabs.find(tab => tab.id === id);
      if (existing) {
        if (payload.replaceLauncher) {
          state.tabs = state.tabs.filter(tab => tab.kind !== 'launcher');
        }
        if (payload.sourceLabel !== undefined) existing.sourceLabel = payload.sourceLabel;
        state.activeTabId = existing.id;
        this.persist();
        return existing;
      }
      const nextTab: RightPaneTab = {
        id,
        kind: 'file',
        title: fileTabTitle(normalizedPath),
        filePath: normalizedPath,
        memberId,
        sourceLabel: payload.sourceLabel ?? null,
      };
      if (payload.replaceLauncher) {
        const launcherIndex = state.tabs.findIndex(tab => tab.kind === 'launcher');
        if (launcherIndex >= 0) state.tabs.splice(launcherIndex, 1, nextTab);
        else state.tabs.push(nextTab);
      } else {
        state.tabs.push(nextTab);
      }
      state.activeTabId = nextTab.id;
      this.persist();
      return nextTab;
    },
    openLauncher(groupId: string) {
      return this.openSingleton(groupId, 'launcher');
    },
    closeTab(groupId: string, tabId: string) {
      const state = this.ensureGroup(groupId);
      const index = state.tabs.findIndex(tab => tab.id === tabId);
      if (index < 0) return;
      state.tabs.splice(index, 1);
      if (state.activeTabId === tabId) {
        const next = state.tabs[Math.min(index, state.tabs.length - 1)] ?? null;
        state.activeTabId = next ? next.id : null;
      }
      this.persist();
    },
    pruneGroups(validGroupIds: string[]) {
      const valid = new Set(validGroupIds);
      let changed = false;
      for (const groupId of Object.keys(this.byGroup)) {
        if (!valid.has(groupId)) {
          delete this.byGroup[groupId];
          changed = true;
        }
      }
      if (changed) this.persist();
    },
  },
});
