import { describe, expect, it } from 'vitest';
import type { DesktopApplicationStatus, HostStatus } from '@/shared/api/raw-types';
import {
  availabilityLabel,
  availabilityVariant,
  capabilityVariant,
  capabilityLabel,
  cliAvailability,
  detailCapabilities,
  detailFacts,
  detailRuntimeCapabilities,
  hostCardModel,
  hostDisplayLabel,
  hostSupportsToolApproval,
  runtimeCapabilityVariant,
} from '@/features/settings/hosts/host-view-model';
import { normalizeTraceHost } from '@/shared/models/host-labels';

const available: DesktopApplicationStatus = {
  kind: 'codex', label: 'Codex', installed: true, state: 'available', reason: null,
  applicationId: 'app-1', bundleVersion: '26.1', engineVersion: '0.169.1',
  verifiedAt: '2026-11-20T00:00:00.000Z', userDisabled: false, lifecycleNote: null, diagnostics: null,
};

const pullOnly: DesktopApplicationStatus = {
  ...available,
  kind: 'dsh',
  label: 'DSH',
  state: 'pull-only',
  applicationId: 'app-2',
  lifecycleNote: '需要手动查看消息',
};

describe('host view model', () => {
  it('collapses available and pull-only into available on the host card', () => {
    expect(hostCardModel('codex', available).stateLabel).toBe('可用');
    expect(hostCardModel('dsh', pullOnly).stateLabel).toBe('可用');
    expect(hostCardModel('dsh', pullOnly).summary).toBe('桌面应用已检测 · 内置引擎可用');
  });

  it('keeps pull-only distinct in detail capabilities', () => {
    const capabilities = detailCapabilities('dsh', pullOnly, { name: 'dsh', status: 'available' });
    expect(capabilities[0].state).toBe('limited');
    expect(capabilityLabel(capabilities[0].state)).toBe('仅拉取');
    expect(capabilities[1].state).toBe('available');
  });

  // 只有不正常的能力项才需要解释，可用项不该带「详情」入口。
  it('attaches a reason only to abnormal capabilities', () => {
    const healthy = detailCapabilities('codex', available, { name: 'codex', status: 'available' });
    expect(healthy.map(item => item.detail)).toEqual([undefined, undefined, undefined]);

    const broken = detailCapabilities('dsh', pullOnly, { name: 'dsh', status: 'error', reason: 'dsh: missing module' });
    expect(broken[0].detail?.body).toContain('需要手动查看消息');
    expect(broken[2].detail?.body).toBe('dsh: missing module');
  });

  it('marks the CLI row as the one that can install in place', () => {
    const capabilities = detailCapabilities('codex', available, { name: 'codex', status: 'missing' });
    expect(capabilities.filter(item => item.action === 'install-cli')).toHaveLength(1);
    expect(capabilities[2].action).toBe('install-cli');
  });

  it('uses one display name for CLI and desktop hosts', () => {
    expect(hostDisplayLabel('codex')).toBe('Codex');
    expect(hostDisplayLabel('claude')).toBe('Claude Code');
    expect(hostDisplayLabel('dsh')).toBe('DeepSeek Harness');
    expect(hostDisplayLabel('zcode')).toBe('ZCode');
    expect(hostDisplayLabel('workbuddy')).toBe('WorkBuddy');
    expect(hostDisplayLabel('codex-desktop')).toBe('Codex 桌面应用');
    expect(hostDisplayLabel('claude-desktop')).toBe('Claude 桌面应用');
    expect(hostDisplayLabel('dsh-desktop')).toBe('DeepSeek Harness 桌面应用');
    expect(hostDisplayLabel('zcode-desktop')).toBe('ZCode 桌面应用');
    expect(hostDisplayLabel('custom')).toBe('custom');
    expect(hostDisplayLabel()).toBe('未选择');
  });

  it('normalizes desktop host aliases for trace parsing while keeping unknown hosts isolated', () => {
    expect(normalizeTraceHost('codex-desktop')).toBe('codex');
    expect(normalizeTraceHost('claude-desktop')).toBe('claude');
    expect(normalizeTraceHost('dsh-desktop')).toBe('dsh');
    expect(normalizeTraceHost('zcode-desktop')).toBe('zcode');
    expect(normalizeTraceHost('codex')).toBe('codex');
    expect(normalizeTraceHost('custom-desktop')).toBe('unknown');
    expect(normalizeTraceHost(null)).toBe('unknown');
  });

  it('maps missing and error CLI hosts to needs-config', () => {
    const missing: HostStatus = { name: 'claude', status: 'missing' };
    const error: HostStatus = { name: 'claude', status: 'error', reason: 'failed' };
    expect(cliAvailability(missing)).toBe('needs-config');
    expect(cliAvailability(error)).toBe('needs-config');
    expect(availabilityLabel(cliAvailability(missing))).toBe('需配置');
  });

  it('uses one semantic color scale for every state label', () => {
    expect(availabilityVariant('available')).toBe('success');
    expect(availabilityVariant('needs-config')).toBe('warning');
    expect(availabilityVariant('unavailable')).toBe('warning');
    expect(capabilityVariant('available')).toBe('success');
    expect(capabilityVariant('limited')).toBe('warning');
    expect(capabilityVariant('needs-config')).toBe('warning');
    expect(capabilityVariant('unavailable')).toBe('warning');
  });

  it('exposes verified state without inventing timestamps', () => {
    const facts = Object.fromEntries(detailFacts(available).map(fact => [fact.label, fact.value]));
    expect(facts['最近验证']).toBe('已验证');
    expect(facts['桌面应用']).toBe('26.1');
    expect(facts['内置引擎']).toBe('0.169.1');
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
