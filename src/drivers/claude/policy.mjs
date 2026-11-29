import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MCP_SERVER_NAME } from '../../host-core/policy-core.mjs';
import { mcpConfig } from '../../host-runtime/transports/mcp-config.mjs';

const CLAUDE_READ_ONLY_BUILTINS = new Set(['Read', 'Glob', 'Grep']);

/**
 * Claude Code --allowedTools 的 allow 规则：外置 MCP server 的全部工具用 mcp__<server>__* 放行。
 * 名字非法（会被 Claude 权限解析拒绝）时返回 null，宁可不放行也不生成无效规则。
 */
export function claudeMcpAllowRule(serverName) {
  if (typeof serverName !== 'string' || !MCP_SERVER_NAME.test(serverName)) return null;
  return `mcp__${serverName}__*`;
}

export function claudeBuiltins(policy) {
  if (policy.mode === 'communication') return [];
  const files = policy.mode === 'read-only' ? [] : ['Edit', 'Write'];
  return ['Read', 'Glob', 'Grep', ...files, ...(policy.allowShell ? ['Bash'] : [])];
}

// Panel Agent 私人会话的 Claude 配置：Write/Edit 不受 Bash 沙箱约束，
// workspace-write 必须用权限路径规则把文件工具收在私人工作区内。
export function claudeExecutionConfig(policy, tools, workspace, browserServers = [], extraWritableRoots = []) {
  const panelAccess = policy.access ?? null;
  const builtins = claudeBuiltins(policy);
  const askApproval = policy.mode !== 'communication' && policy.approvalMode === 'ask';
  const allowed = tools.map(tool => `mcp__agent_team__${tool.name}`);
  if (askApproval && !allowed.includes('mcp__agent_team__approval_request')) {
    allowed.push('mcp__agent_team__approval_request');
  }
  if (policy.allowBrowser === true && policy.mode !== 'communication') {
    for (const server of Array.isArray(browserServers) ? browserServers : []) {
      const rule = claudeMcpAllowRule(server?.name);
      if (rule && !allowed.includes(rule)) allowed.push(rule);
    }
  }
  const extraRoots = (Array.isArray(extraWritableRoots) ? extraWritableRoots : [])
    .filter(root => typeof root === 'string' && root && root !== workspace);
  let sandbox = null;
  if (panelAccess === 'workspace-write') {
    allowed.push(...(askApproval ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Bash', 'Edit(**)', 'Write(**)']));
    sandbox = {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
      ...(askApproval ? { autoAllowBashIfSandboxed: false } : {}),
    };
  } else {
    allowed.push(...(askApproval ? builtins.filter(tool => CLAUDE_READ_ONLY_BUILTINS.has(tool)) : builtins));
    if (panelAccess !== 'full-access' && policy.allowShell) {
      const filesystem = policy.mode === 'read-only'
        ? { denyWrite: [workspace] }
        : extraRoots.length
          ? { allowWrite: extraRoots }
          : null;
      sandbox = {
        enabled: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        ...(askApproval ? { autoAllowBashIfSandboxed: false } : {}),
        ...(filesystem ? { filesystem } : {}),
      };
    }
  }
  return { builtins, allowed, sandbox };
}

/**
 * Claude 受控启动的 mcp-config 内容：agent_team 永远优先；浏览器 MCP 只克隆探测到的 stdio 配置，
 * 名字冲突/形状不完整一律跳过，绝不替换 agent_team 或猜测配置。
 */
export function claudeMcpServersConfig(config, browserServers = []) {
  const mcpServers = { agent_team: config };
  for (const server of Array.isArray(browserServers) ? browserServers : []) {
    const name = server?.name;
    if (typeof name !== 'string' || !name || name === 'agent_team' || mcpServers[name]) continue;
    const entry = server?.config ?? {};
    if (typeof entry.command !== 'string' || !entry.command) continue;
    mcpServers[name] = {
      command: entry.command,
      args: Array.isArray(entry.args) ? [...entry.args] : [],
      env: entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? { ...entry.env } : {},
      ...(typeof entry.cwd === 'string' && entry.cwd ? { cwd: entry.cwd } : {}),
    };
  }
  return { mcpServers };
}

export function writeClaudeMcpFile(directory, socketPath, endpoint, turnId, { browserServers = [] } = {}) {
  const dir = resolve(directory, 'endpoints', endpoint.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = mcpConfig({ socketPath, endpoint, turnId });
  const claudePath = resolve(dir, 'claude.json');
  writeFileSync(claudePath, JSON.stringify(claudeMcpServersConfig(config, browserServers)), { mode: 0o600 });
  return claudePath;
}
