// 零 I/O 纯审批决策核心：处理高危工具分类、工作区边界、安全命令前缀白名单与审批状态流转。
import { isAbsolute, posix, relative, resolve } from 'node:path';

export const APPROVAL_MODES = Object.freeze(['auto', 'ask']);
export const DEFAULT_APPROVAL_MODE = 'auto';
export const APPROVAL_DECISIONS = Object.freeze(['allow_once', 'allow_session', 'deny']);

// 绝不允许通过「本会话允许同类」通配的高危命令或通用外壳。
export const UNSAFE_SHELL_PREFIXES = new Set([
  'rm', 'rmdir', 'sudo', 'su', 'doas', 'dd', 'mkfs', 'fdisk', 'parted',
  'chmod', 'chown', 'chgrp', 'kill', 'killall', 'pkill', 'shutdown',
  'reboot', 'halt', 'poweroff', 'bash', 'sh', 'zsh', 'fish', 'dash',
  'csh', 'tcsh', 'ksh', 'cmd', 'powershell', 'pwsh', 'eval', 'exec',
  'env', 'xargs', 'nohup', 'curl', 'wget',
]);

// 多词运行器（提取 "runner subcommand" 作为精确安全前缀，避免过度通配整个 runner）。
const MULTI_WORD_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'bun', 'git', 'cargo', 'go', 'docker', 'kubectl']);
const UNSAFE_GIT_SUBCOMMANDS = new Set([
  'push', 'reset', 'clean', 'rebase', 'merge', 'cherry-pick', 'branch',
  'checkout', 'switch', 'restore', 'tag', 'remote', 'gc', 'prune', 'filter-repo',
]);
const SHELL_CONTROL_PATTERN = /[&;|`\n\r><]|\$\(/;

const SHELL_TOOL_NAMES = new Set([
  'bash', 'shell', 'command', 'commandexecution', 'item/commandexecution',
  'exec_command', 'run_command', 'terminal', 'computer_use',
]);
const FILE_WRITE_TOOL_NAMES = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'filechange', 'item/filechange',
  'apply_patch', 'create_file', 'write_file', 'delete_file', 'remove_file',
]);

/** 规范化审批模式取值；allowNull 用于成员未覆写时保留 null 继承群设置。 */
export function normalizeApprovalMode(value, { allowNull = false } = {}) {
  if (value === null || value === undefined || value === '') {
    return allowNull ? null : DEFAULT_APPROVAL_MODE;
  }
  if (typeof value === 'string' && APPROVAL_MODES.includes(value)) return value;
  throw new Error(`无效的审批模式: ${String(value)}`);
}

/** 计算最终生效的审批模式（硬件不支持时强制诚实回落 'auto'）。 */
export function effectiveApprovalMode({ groupMode = DEFAULT_APPROVAL_MODE, memberMode = null, approvalSupported = true }) {
  const requestedGroup = normalizeApprovalMode(groupMode);
  const requestedMember = normalizeApprovalMode(memberMode, { allowNull: true });
  const requested = requestedMember ?? requestedGroup;
  if (!approvalSupported) {
    return { requested, effective: 'auto', supported: false };
  }
  return { requested, effective: requested, supported: true };
}

/** 将宿主工具分类为 shell / file_write / read_only。 */
export function classifyToolAction({ toolName = '', toolKind = null } = {}) {
  if (toolKind === 'shell' || toolKind === 'file_write' || toolKind === 'read_only') return toolKind;
  const normalized = String(toolName).trim().toLowerCase();
  if (!normalized) return 'read_only';
  if (SHELL_TOOL_NAMES.has(normalized)) return 'shell';
  if (FILE_WRITE_TOOL_NAMES.has(normalized)) return 'file_write';
  if (normalized.includes('bash') || normalized.includes('shell') || normalized.includes('command')) return 'shell';
  if (normalized.includes('write') || normalized.includes('edit') || normalized.includes('patch') || normalized.includes('filechange')) return 'file_write';
  return 'read_only';
}

/**
 * 提取可用于「本会话允许同类」的安全命令前缀。
 * 包含管道/链接/重定向/子命令替换或高危命令时返回 null，仅允许单次放行。
 */
export function extractSafeShellPrefix(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed || SHELL_CONTROL_PATTERN.test(trimmed)) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  const baseRaw = tokens[0].replace(/^['"]|['"]$/g, '');
  const baseName = posix.basename(baseRaw.replaceAll('\\', '/')).toLowerCase();
  if (!baseName || baseName.startsWith('-') || baseName.includes('=') || UNSAFE_SHELL_PREFIXES.has(baseName)) {
    return null;
  }

  if (MULTI_WORD_RUNNERS.has(baseName)) {
    const sub = tokens.slice(1).find(token => !token.startsWith('-'))?.replace(/^['"]|['"]$/g, '').toLowerCase() ?? '';
    if (!sub) return null;
    if (baseName === 'git' && UNSAFE_GIT_SUBCOMMANDS.has(sub)) return null;
    if (baseName === 'npm' && ['exec', 'x', 'publish'].includes(sub)) return null;
    if (baseName === 'npx') return null;
    return `${baseName} ${sub}`;
  }

  return baseName;
}

/** 纯路径归属校验（不访问磁盘）：判断目标路径是否严格位于允许的工作区/worktree 根内。 */
export function isPathInsideWorkspace(targetPath, allowedRoots = []) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (!Array.isArray(allowedRoots) || !allowedRoots.length) return false;
  const trimmedTarget = targetPath.trim();
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const resolvedRoot = resolve(root);
    const resolvedTarget = isAbsolute(trimmedTarget) ? resolve(trimmedTarget) : resolve(resolvedRoot, trimmedTarget);
    const rel = relative(resolvedRoot, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true;
  }
  return false;
}

/** 校验全部目标文件路径均存在且严格落在工作区/worktree 根内；缺失路径按 fail-closed 拒绝会话级放行。 */
function areAllFilePathsInsideWorkspace({ filePath = null, filePaths = null, allowedRoots = [] }) {
  const list = Array.isArray(filePaths)
    ? filePaths.filter(item => typeof item === 'string' && item.trim())
    : [];
  const normalized = list.length
    ? list
    : (typeof filePath === 'string' && filePath.trim() ? [filePath.trim()] : []);
  if (!normalized.length) return false;
  return normalized.every(item => isPathInsideWorkspace(item, allowedRoots));
}

/**
 * 裁决单次工具调用是否需要挂起等待人工审批。
 * @param {{
 *   approvalMode: string,
 *   approvalSupported?: boolean,
 *   toolKind: 'shell' | 'file_write' | 'read_only',
 *   command?: string | null,
 *   filePath?: string | null,
 *   filePaths?: string[] | null,
 *   allowedRoots?: string[],
 *   sessionAllowlist?: { allowFileWrite?: boolean, shellPrefixes?: Set<string> | string[] } | null,
 * }} input
 */
export function decideToolApproval({
  approvalMode,
  approvalSupported = true,
  toolKind,
  command = null,
  filePath = null,
  filePaths = null,
  allowedRoots = [],
  sessionAllowlist = null,
}) {
  if (!approvalSupported || approvalMode !== 'ask' || toolKind === 'read_only') {
    return { action: 'allow', reason: 'not_required' };
  }
  if (toolKind === 'file_write') {
    const insideWorkspace = areAllFilePathsInsideWorkspace({ filePath, filePaths, allowedRoots });
    if (insideWorkspace && sessionAllowlist?.allowFileWrite) {
      return { action: 'allow', reason: 'session_file_write_allowed' };
    }
    return { action: 'prompt', allowSessionEligible: insideWorkspace };
  }
  if (toolKind === 'shell') {
    const safePrefix = extractSafeShellPrefix(command);
    const allowedSet = sessionAllowlist?.shellPrefixes instanceof Set
      ? sessionAllowlist.shellPrefixes
      : new Set(sessionAllowlist?.shellPrefixes ?? []);
    if (safePrefix && allowedSet.has(safePrefix)) {
      return { action: 'allow', reason: 'session_shell_prefix_allowed', allowSessionPrefix: safePrefix };
    }
    return {
      action: 'prompt',
      allowSessionEligible: Boolean(safePrefix),
      allowSessionPrefix: safePrefix,
    };
  }
  return { action: 'prompt', allowSessionEligible: false };
}

/** 裁决用户对某条 pending 审批的点击动作并产出状态迁移与会话放行规则。 */
export function applyApprovalDecision({ currentState, decision, toolKind, command = null, allowedRoots = [], filePath = null, filePaths = null }) {
  if (currentState !== 'pending') {
    return {
      ok: false,
      status: 409,
      code: 'APPROVAL_NOT_PENDING',
      reason: `审批请求已处于 ${currentState} 状态，不能重复操作`,
    };
  }
  if (!APPROVAL_DECISIONS.includes(decision)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_APPROVAL_DECISION',
      reason: `无效的审批裁决: ${String(decision)}`,
    };
  }
  if (decision === 'allow_once') {
    return {
      ok: true,
      nextState: 'approved_once',
      allow: true,
      sessionGrant: null,
    };
  }
  if (decision === 'allow_session') {
    let sessionGrant = null;
    if (toolKind === 'file_write') {
      const inside = areAllFilePathsInsideWorkspace({ filePath, filePaths, allowedRoots });
      if (inside) sessionGrant = { kind: 'file_write', roots: allowedRoots };
    } else if (toolKind === 'shell') {
      const prefix = extractSafeShellPrefix(command);
      if (prefix) sessionGrant = { kind: 'shell', prefix };
    }
    return {
      ok: true,
      nextState: 'approved_session',
      allow: true,
      sessionGrant,
    };
  }
  return {
    ok: true,
    nextState: 'denied',
    allow: false,
    sessionGrant: null,
  };
}

/** 停止或中途纠偏某回合时，批量计算需要自动取消的等待中审批项。 */
export function cancelPendingApprovalsForTurn(pendingRows = [], turnId) {
  if (!turnId || !Array.isArray(pendingRows)) return [];
  return pendingRows
    .filter(row => row && row.turn_id === turnId && row.state === 'pending')
    .map(row => ({
      id: row.id,
      nextState: 'cancelled',
      hostDecision: { allow: false, cancelled: true },
    }));
}
