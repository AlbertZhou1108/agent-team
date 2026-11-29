import { describe, expect, it } from 'vitest';
import type { DesktopApplicationStatus, HostStatus } from '@/shared/api/raw-types';
import {
  CLI_HOST_KINDS,
  DESKTOP_HOST_KINDS,
  cliCapability,
  cliDetailFacts,
  cliDetailState,
  cliListState,
  cliSummary,
  desktopCapability,
  desktopDetailFacts,
  desktopDetailNotice,
  desktopDetailState,
  desktopListState,
  detailRuntimeCapabilities,
  detailStateLabel,
  detailStateVariant,
  hostDisplayLabel,
  hostSupportsToolApproval,
  listStateLabel,
  listStateVariant,
  normalizeHostDetailTarget,
  runtimeCapabilityVariant,
  unifiedHostCardModel,
  unifiedListState,
  unifiedVersionSummary,
} from '@/features/settings/hosts/host-view-model';
import { normalizeTraceHost } from '@/shared/models/host-labels';

const baseAvailable: DesktopApplicationStatus = {
  kind: 'codex',
  label: 'Codex',
  installed: true,
  state: 'available',
  reason: null,
  applicationId: 'app-codex',
  installPath: '/Applications/Codex.app',
  bundleVersion: '26.1117.31558',
  verifiedAt: '2026-11-29T00:00:00.000Z',
  userDisabled: false,
  lifecycleNote: null,
  diagnostics: null,
};

const workbuddyPullOnly: DesktopApplicationStatus = {
  ...baseAvailable,
  kind: 'workbuddy',
  label: 'WorkBuddy',
  state: 'pull-only',
  applicationId: 'app-wb',
  installPath: '/Applications/WorkBuddy AI.app',
  bundleVersion: '5.11.7',
  lifecycleNote: '首次写入 MCP 配置后需重启 WorkBuddy 并在「MCP 服务管理」中点击「信任」启用；保持 Pull-only。',
};

const installedNeedsConfig: DesktopApplicationStatus = {
  ...baseAvailable,
  kind: 'zcode',
  label: 'ZCode',
  state: 'unavailable',
  reason: '尚未通过验证',
  applicationId: 'app-zcode',
  installPath: '/Applications/ZCode.app',
  bundleVersion: '4.0.0',
  verifiedAt: null,
  diagnostics: null,
};

const verifyFailed: DesktopApplicationStatus = {
  ...installedNeedsConfig,
  reason: 'MCP 握手失败',
  verifiedAt: '2026-11-29T01:00:00.000Z',
  diagnostics: { controller: { ok: false, reason: '进程未响应' } },
};

const userDisabled: DesktopApplicationStatus = {
  ...baseAvailable,
  kind: 'claude',
  label: 'Claude',
  state: 'unavailable',
  reason: '用户已手动停用',
  installPath: '/Applications/Claude.app',
  bundleVersion: '6.6395.1',
  userDisabled: true,
};

const notInstalled: DesktopApplicationStatus = {
  kind: 'dsh',
  label: 'DeepSeek Harness',
  installed: false,
  state: 'unavailable',
  reason: '未检测到应用安装',
  applicationId: null,
};

describe('host view model', () => {
  it('separates 3 CLI execution hosts from 5 external desktop controllers', () => {
    expect(CLI_HOST_KINDS).toEqual(['codex', 'claude', 'dsh']);
    expect(DESKTOP_HOST_KINDS).toEqual(['codex', 'claude', 'dsh', 'zcode', 'workbuddy']);
  });

  it('normalizes detail route targets with tab support and legacy plane compatibility', () => {
    expect(normalizeHostDetailTarget('codex', 'cli')).toEqual({ kind: 'codex', tab: 'cli', supportsCli: true });
    expect(normalizeHostDetailTarget('codex', 'desktop')).toEqual({ kind: 'codex', tab: 'desktop', supportsCli: true });
    expect(normalizeHostDetailTarget('claude', undefined)).toEqual({ kind: 'claude', tab: 'cli', supportsCli: true });
    expect(normalizeHostDetailTarget('claude', 'invalid')).toEqual({ kind: 'claude', tab: 'cli', supportsCli: true });
    expect(normalizeHostDetailTarget('claude', undefined, 'desktop')).toEqual({ kind: 'claude', tab: 'desktop', supportsCli: true });
    expect(normalizeHostDetailTarget('zcode', 'cli')).toEqual({ kind: 'zcode', tab: 'desktop', supportsCli: false });
    expect(normalizeHostDetailTarget('workbuddy', 'cli')).toEqual({ kind: 'workbuddy', tab: 'desktop', supportsCli: false });
    expect(normalizeHostDetailTarget(['dsh'], ['desktop'])).toEqual({ kind: 'dsh', tab: 'desktop', supportsCli: true });
    expect(normalizeHostDetailTarget('unknown')).toBeNull();
    expect(normalizeHostDetailTarget(null)).toBeNull();
  });

  it('aggregates unified 5-host coarse list states and slash-separated version summaries', () => {
    const cliCodex: HostStatus = { name: 'codex', status: 'available', version: '0.171.0' };
    const cliClaudeMissing: HostStatus = { name: 'claude', status: 'missing' };
    const cliDshMissing: HostStatus = { name: 'dsh', status: 'missing' };

    expect(unifiedHostCardModel('codex', cliCodex, baseAvailable)).toEqual({
      kind: 'codex',
      title: 'Codex',
      summary: 'CLI v0.171.0 / 桌面端 26.1117.31558',
      listState: 'available',
      stateLabel: '可用',
      supportsCli: true,
    });
    expect(unifiedHostCardModel('codex', cliCodex, notInstalled)).toMatchObject({
      title: 'Codex',
      summary: 'CLI v0.171.0',
      listState: 'available',
      stateLabel: '可用',
    });
    expect(unifiedHostCardModel('claude', cliClaudeMissing, { ...baseAvailable, kind: 'claude', bundleVersion: '6.6395.1' })).toMatchObject({
      title: 'Claude Code',
      summary: '桌面端 6.6395.1',
      listState: 'available',
      stateLabel: '可用',
    });
    expect(unifiedHostCardModel('dsh', cliDshMissing, notInstalled)).toEqual({
      kind: 'dsh',
      title: 'DeepSeek Harness',
      summary: null,
      listState: 'unavailable',
      stateLabel: '不可用',
      supportsCli: true,
    });
    expect(unifiedHostCardModel('zcode', undefined, { ...userDisabled, kind: 'zcode', bundleVersion: '4.0.0' })).toEqual({
      kind: 'zcode',
      title: 'ZCode',
      summary: '桌面端 4.0.0',
      listState: 'disabled',
      stateLabel: '已停用',
      supportsCli: false,
    });
    expect(unifiedHostCardModel('workbuddy', undefined, workbuddyPullOnly)).toEqual({
      kind: 'workbuddy',
      title: 'WorkBuddy',
      summary: '桌面端 5.11.7',
      listState: 'available',
      stateLabel: '可用',
      supportsCli: false,
    });

    // CLI 可用即使桌面端手动停用，整体列表仍保持「可用」；两平面都不可用才降为「已停用/不可用」。
    expect(unifiedListState('claude', { name: 'claude', status: 'available' }, userDisabled)).toBe('available');
    expect(unifiedListState('claude', cliClaudeMissing, userDisabled)).toBe('disabled');
    expect(unifiedListState('zcode', undefined, verifyFailed)).toBe('unavailable');
    expect(unifiedVersionSummary('dsh', { name: 'dsh', status: 'available' }, { ...notInstalled, installed: false })).toBeNull();
    expect(desktopListState(verifyFailed)).toBe('unavailable');
    expect(listStateLabel('available')).toBe('可用');
    expect(listStateVariant('available')).toBe('success');
    expect(listStateLabel('unavailable')).toBe('不可用');
    expect(listStateVariant('unavailable')).toBe('secondary');
    expect(listStateLabel('disabled')).toBe('已停用');
    expect(listStateVariant('disabled')).toBe('outline');
  });

  it('distinguishes all 5 fine-grained states in detail views and omits banners/details when healthy', () => {
    expect(desktopDetailState(baseAvailable)).toBe('available');
    expect(desktopDetailNotice(baseAvailable)).toBeNull();
    expect(desktopCapability(baseAvailable)).toMatchObject({
      label: '桌面主控',
      description: '主动唤醒',
      state: 'available',
      detail: undefined,
    });

    expect(desktopDetailState(workbuddyPullOnly)).toBe('pull-only');
    expect(detailStateLabel('pull-only')).toBe('仅拉取');
    expect(detailStateVariant('pull-only')).toBe('warning');
    expect(desktopDetailNotice(workbuddyPullOnly)).toContain('WorkBuddy');
    expect(desktopCapability(workbuddyPullOnly).detail?.body).toContain('Pull-only');

    expect(desktopDetailState(installedNeedsConfig)).toBe('needs-config');
    expect(detailStateLabel('needs-config')).toBe('需配置');
    expect(detailStateVariant('needs-config')).toBe('warning');

    expect(desktopDetailState(verifyFailed)).toBe('unavailable');
    expect(desktopDetailState(notInstalled)).toBe('unavailable');
    expect(detailStateVariant('unavailable')).toBe('secondary');

    expect(desktopDetailState(userDisabled)).toBe('disabled');
    expect(detailStateLabel('disabled')).toBe('已停用');
    expect(detailStateVariant('disabled')).toBe('outline');
  });

  it('exposes factual desktop facts without obsolete builtin engine rows', () => {
    const facts = Object.fromEntries(desktopDetailFacts(workbuddyPullOnly).map(fact => [fact.label, fact.value]));
    expect(facts['接入']).toBe('已接入');
    expect(facts['验证']).toBe('已验证');
    expect(facts['版本']).toBe('5.11.7');
    expect(facts['路径']).toBe('/Applications/WorkBuddy AI.app');
    expect(facts['内置引擎']).toBeUndefined();

    const missingFacts = Object.fromEntries(desktopDetailFacts(notInstalled).map(fact => [fact.label, fact.value]));
    expect(missingFacts).toEqual({ 接入: '未检测到', 验证: '未验证', 版本: '未知', 路径: '未检测到' });
  });

  it('models CLI execution hosts cleanly for detail tabs', () => {
    const ok: HostStatus = { name: 'codex', status: 'available', version: '0.171.0' };
    const missing: HostStatus = { name: 'dsh', status: 'missing', reason: 'not found' };
    const errored: HostStatus = { name: 'claude', status: 'error', reason: 'timeout' };

    expect(cliListState(ok)).toBe('available');
    expect(cliListState(missing)).toBe('unavailable');
    expect(cliDetailState(missing)).toBe('unavailable');
    expect(cliSummary(missing)).toBe('未安装');
    expect(cliSummary(errored)).toBe('timeout');

    const healthyCap = cliCapability('codex', ok);
    expect(healthyCap.description).toBe('v0.171.0');
    expect(healthyCap.detail).toBeUndefined();
    expect(healthyCap.action).toBe('install-cli');

    const missingCap = cliCapability('dsh', missing);
    expect(missingCap.state).toBe('unavailable');
    expect(missingCap.action).toBe('install-cli');
    expect(missingCap.detail?.body).toBe('not found');

    const facts = Object.fromEntries(cliDetailFacts('codex', ok).map(item => [item.label, item.value]));
    expect(facts).toEqual({ 宿主: 'codex', 状态: '可用', 版本: 'v0.171.0' });
  });

  it('preserves historical display labels and trace host normalization', () => {
    expect(hostDisplayLabel('codex')).toBe('Codex');
    expect(hostDisplayLabel('claude')).toBe('Claude Code');
    expect(hostDisplayLabel('dsh')).toBe('DeepSeek Harness');
    expect(hostDisplayLabel('zcode')).toBe('ZCode');
    expect(hostDisplayLabel('workbuddy')).toBe('WorkBuddy');
    expect(hostDisplayLabel('codex-desktop')).toBe('Codex 桌面应用');
    expect(hostDisplayLabel('claude-desktop')).toBe('Claude 桌面应用');
    expect(hostDisplayLabel('dsh-desktop')).toBe('DeepSeek Harness 桌面应用');
    expect(hostDisplayLabel('zcode-desktop')).toBe('ZCode 桌面应用');
    expect(hostDisplayLabel('workbuddy-desktop')).toBe('WorkBuddy 桌面应用');
    expect(hostDisplayLabel('custom')).toBe('custom');
    expect(hostDisplayLabel()).toBe('未选择');

    expect(normalizeTraceHost('codex-desktop')).toBe('codex');
    expect(normalizeTraceHost('claude-desktop')).toBe('claude');
    expect(normalizeTraceHost('dsh-desktop')).toBe('dsh');
    expect(normalizeTraceHost('zcode-desktop')).toBe('zcode');
    expect(normalizeTraceHost('codex')).toBe('codex');
    expect(normalizeTraceHost('custom-desktop')).toBe('unknown');
    expect(normalizeTraceHost(null)).toBe('unknown');
  });

  it('aggregates objective host runtime capabilities from backend metadata without hardcoded fallback tables', () => {
    const codexCaps = detailRuntimeCapabilities(
      'codex',
      {
        name: 'codex',
        status: 'available',
        capabilities: {
          toolApprovalSupported: true,
          toolApprovalReason: null,
          toolApprovalDetail: 'on-request RPC',
          browserMode: 'native',
          browserDetail: '原生浏览器工具',
          worktreeSupported: true,
          worktreeDetail: '受管 worktree',
        },
      },
      {
        version: 1,
        host: 'codex',
        source: 'cli',
        defaultModel: 'gpt-5',
        reasoningEfforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
        models: [{ key: 'gpt-5', id: 'gpt-5', label: 'GPT-5', inputModalities: ['text', 'image'], contextWindow: 256000, reasoningEfforts: [], isDefault: true }],
      },
    );
    const byKey = Object.fromEntries(codexCaps.map(item => [item.key, item]));
    expect(byKey.modalities).toMatchObject({ value: '支持图片', state: 'supported' });
    expect(byKey.context).toMatchObject({ value: '256K', state: 'supported' });
    expect(byKey.reasoning).toMatchObject({ value: '2 档可用', state: 'supported' });
    expect(byKey.browser).toMatchObject({ value: '原生支持', state: 'supported', detail: '原生浏览器工具' });
    expect(byKey.worktree).toMatchObject({ value: '支持', state: 'supported', detail: '受管 worktree' });
    expect(byKey.tool_approval).toMatchObject({ value: '支持', state: 'supported', detail: 'on-request RPC' });

    const dshCaps = detailRuntimeCapabilities(
      'dsh',
      {
        name: 'dsh',
        status: 'available',
        capabilities: {
          toolApprovalSupported: false,
          toolApprovalReason: '不支持逐次审批',
          browserMode: 'mcp',
          worktreeSupported: true,
        },
      },
    );
    const dshApproval = dshCaps.find(item => item.key === 'tool_approval');
    expect(dshApproval).toMatchObject({ value: '不支持', state: 'unsupported', detail: '不支持逐次审批' });
    expect(dshCaps.find(item => item.key === 'browser')).toMatchObject({ value: '依赖 MCP', state: 'limited' });
    expect(runtimeCapabilityVariant('supported')).toBe('success');
    expect(runtimeCapabilityVariant('limited')).toBe('warning');
    expect(runtimeCapabilityVariant('unsupported')).toBe('secondary');

    const unsynced = detailRuntimeCapabilities('codex', { name: 'codex', status: 'available' });
    expect(unsynced.find(item => item.key === 'browser')).toMatchObject({ value: '未同步', state: 'unknown' });
    expect(unsynced.find(item => item.key === 'worktree')).toMatchObject({ value: '未同步', state: 'unknown' });
    expect(unsynced.find(item => item.key === 'tool_approval')).toMatchObject({ value: '未同步', state: 'unknown' });

    expect(hostSupportsToolApproval({ capabilities: { toolApprovalSupported: true, toolApprovalReason: null } })).toBe(true);
    expect(hostSupportsToolApproval({ capabilities: { toolApprovalSupported: false, toolApprovalReason: 'static' } })).toBe(false);
    expect(hostSupportsToolApproval({ toolApprovalSupported: true, toolApprovalReason: null })).toBe(true);
    expect(hostSupportsToolApproval(null)).toBe(false);
  });
});
