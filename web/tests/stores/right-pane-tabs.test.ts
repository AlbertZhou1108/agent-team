import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { fileTabId, fileTabTitle, useRightPaneTabsStore } from '@/stores/right-pane-tabs';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
  };
}

describe('right-pane-tabs store', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    setActivePinia(createPinia());
  });

  it('initializes each group with overview and members independently', () => {
    const store = useRightPaneTabsStore();
    const g1 = store.ensureGroup('g1');
    expect(g1.tabs.map(t => t.kind)).toEqual(['overview', 'members']);
    expect(g1.activeTabId).toBe('overview');

    store.openSingleton('g1', 'review');
    expect(store.ensureGroup('g1').tabs.map(t => t.kind)).toEqual(['overview', 'members', 'review']);
    expect(store.ensureGroup('g2').tabs.map(t => t.kind)).toEqual(['overview', 'members']);
  });

  it('deduplicates singleton tabs and multi-file tabs by memberId + path', () => {
    const store = useRightPaneTabsStore();
    store.openSingleton('g1', 'review');
    store.openSingleton('g1', 'review');
    expect(store.ensureGroup('g1').tabs.filter(t => t.kind === 'review')).toHaveLength(1);

    const a = store.openFile('g1', { filePath: 'src/hosts/worktree.mjs', memberId: 'm1', sourceLabel: 'worktree · 研发' });
    const aDup = store.openFile('g1', { filePath: 'src/hosts/worktree.mjs', memberId: 'm1' });
    const b = store.openFile('g1', { filePath: 'src/hosts/worktree.mjs', memberId: null, sourceLabel: '主工作区' });
    expect(a.id).toBe(aDup.id);
    expect(a.id).not.toBe(b.id);
    expect(a.title).toBe('worktree.mjs');
    expect(fileTabId('src\\a.ts', 'm1')).toBe('file:m1:src/a.ts');
    expect(fileTabTitle('docs/adr/0017.md#L10-L20')).toBe('0017.md');
  });

  it('replaces launcher tab in place and falls back cleanly when closing tabs', () => {
    const store = useRightPaneTabsStore();
    store.openLauncher('g1');
    expect(store.ensureGroup('g1').activeTabId).toBe('launcher');

    store.openSingleton('g1', 'tools', { replaceLauncher: true });
    expect(store.ensureGroup('g1').tabs.some(t => t.kind === 'launcher')).toBe(false);
    expect(store.ensureGroup('g1').activeTabId).toBe('tools');

    store.closeTab('g1', 'tools');
    expect(store.ensureGroup('g1').activeTabId).toBe('members');

    store.closeTab('g1', 'members');
    store.closeTab('g1', 'overview');
    expect(store.ensureGroup('g1').tabs).toHaveLength(0);
    expect(store.ensureGroup('g1').activeTabId).toBeNull();
  });

  it('prunes deleted groups from persisted state', () => {
    const store = useRightPaneTabsStore();
    store.openSingleton('g1', 'review');
    store.openSingleton('g2', 'tools');
    store.pruneGroups(['g1']);
    expect(Object.keys(store.byGroup)).toEqual(['g1']);
  });
});
