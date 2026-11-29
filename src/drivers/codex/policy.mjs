import { browserMcpServers, sandboxMode } from '../../host-core/policy-core.mjs';

export function codexPolicyConfig(policy, servers = []) {
  // allowBrowser 只解除浏览器/Computer Use/看图与浏览器 MCP 的禁用；其余高危特性保持关闭。
  const browserAllowed = policy.allowBrowser === true && policy.mode !== 'communication';
  const disabled = ['apps', 'plugins', 'multi_agent', 'js_repl', 'code_mode', 'code_mode_host', 'image_generation', 'skill_search', 'workspace_dependencies'];
  const browserFeatures = ['browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'view_image'];
  const names = Array.isArray(servers) ? servers : [];
  const browserServers = browserAllowed ? browserMcpServers(names) : [];
  const deniedServers = names.filter(name => !browserServers.includes(name));
  return {
    web_search: 'disabled',
    ...Object.fromEntries(disabled.map(k => [`features.${k}`, false])),
    ...Object.fromEntries(browserFeatures.map(k => [`features.${k}`, browserAllowed])),
    'features.shell_tool': policy.allowShell,
    'features.unified_exec': policy.allowShell,
    ...Object.fromEntries(deniedServers.map(name => [`mcp_servers.${name}.enabled`, false])),
    ...Object.fromEntries(browserServers.map(name => [`mcp_servers.${name}.enabled`, true])),
  };
}

export function codexSandboxConfig(policy, workspace, extraWritableRoots = []) {
  const sandbox = sandboxMode(policy.mode);
  const extraRoots = (Array.isArray(extraWritableRoots) ? extraWritableRoots : [])
    .filter(root => typeof root === 'string' && root && root !== workspace);
  const turnSandboxPolicy = policy.mode === 'full-access'
    ? { type: 'dangerFullAccess' }
    : policy.mode === 'workspace-write'
      ? { type: 'workspaceWrite', writableRoots: [workspace, ...extraRoots], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
      : { type: 'readOnly', networkAccess: false };
  return { sandbox, turnSandboxPolicy };
}
