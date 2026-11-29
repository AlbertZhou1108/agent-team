/**
 * 跨宿主通用的纯策略与附件清单工具（零 I/O）。
 *
 * 宿主专属策略配置（如 Codex features/sandbox、Claude builtins/allowedTools、
 * DSH 工具前缀）逐步下沉至各自 `src/drivers/<host>/`；本文件只保留通用规范。
 */

const POLICY_MODES = ['communication', 'read-only', 'workspace-write', 'full-access'];

export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/;

// 外置浏览器 MCP 的安全名称白名单：只按名字匹配，不按模型名或正文猜测。
const BROWSER_MCP_PATTERN = /(?:playwright|puppeteer|chrome[-_]?devtools|browser|computer[-_]?use)/i;

export function executionPolicy(context) {
  const mode = context.policy?.mode ?? 'communication';
  if (!POLICY_MODES.includes(mode)) throw new Error('未知执行策略');
  const panelAccess = context.policy?.access ?? null;
  return {
    mode,
    allowShell: mode !== 'communication' && context.policy?.allowShell === true,
    allowBrowser: mode !== 'communication' && context.policy?.allowBrowser === true,
    approvalMode: mode !== 'communication' && context.policy?.approvalMode === 'ask' ? 'ask' : 'auto',
    ...(panelAccess ? { access: panelAccess } : {}),
  };
}

// Panel Agent 私人会话的 full-access 映射到宿主的无文件沙箱模式。
export function sandboxMode(mode) {
  if (mode === 'full-access' || mode === 'danger-full-access') return 'danger-full-access';
  if (mode === 'workspace-write') return 'workspace-write';
  return 'read-only';
}

export function isBrowserMcpServer(name) {
  return typeof name === 'string' && BROWSER_MCP_PATTERN.test(name);
}

export function browserMcpServers(servers = []) {
  return (Array.isArray(servers) ? servers : []).filter(isBrowserMcpServer);
}

export function policyObservation(host, policy, detail) {
  return {
    host,
    requested: policy,
    mechanism: detail,
    scope: '宿主工具和执行限制；非整进程绝对隔离',
    verified: 'configuration-applied',
    externalAccess: '文件策略不等于全部外部访问限制',
  };
}

// 附件只服务于 Panel 私人会话;communication 投递路径不接收附件输入,也不因此扩大权限。
export function panelAttachmentsAllowed(policy) {
  return Boolean(policy?.access);
}

// 附件内部文件清单:只出现在宿主调用输入中,绝不写回用户可见正文或浏览器消息。
export function attachmentManifest(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return '';
  return list.map(item => `[attachment:${item.id}] ${item.mediaType} ${item.name} -> ${item.path}`).join('\n');
}
