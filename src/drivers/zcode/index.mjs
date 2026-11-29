import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';
import { applyZcodeHome, resolveZcodeLaunch, wakeZcodeAppServer, zcodeWakeFingerprint } from './wake.mjs';

const ZCODE_APPROVAL_REASON = 'ZCode 为外部桌面主控，不支持框架侧成员执行与工具审批';

/**
 * 桌面应用类主控（ZCode）：成员执行全部收敛至独立 CLI（codex / claude / dsh），
 * ZCode 仅保留外部桌面主控身份、app-server 协议主动唤醒与工作区 MCP 授信辅助。
 */
export const ZCODE_CAPABILITIES = Object.freeze({
  'session.deliver': true,
  'turn.observe': true,
  'exec.read': false,
  'exec.write': false,
  'exec.shell': false,
  'user.elicit': false,
  'user.notify': false,
  'telemetry.tokens.direct': false,
  'telemetry.tokens.derived': false,
  'telemetry.turn_time': false,
  'telemetry.context_window': false,
});

export const ZCODE_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'unsupported',
  worktreeSupported: false,
  toolApprovalSupported: false,
  toolApprovalReason: ZCODE_APPROVAL_REASON,
});

/**
 * 对 agent_team MCP server 做 workspace 级授信：无头协议会话里没人点审批，
 * 未授信 server 的工具调用会被权限系统拒绝（Permission request failed）。
 */
export async function trustWorkspaceMcpServers(protocol, workspace, serverNames = ['agent_team']) {
  const listed = await protocol.request('mcp/list', { workspace }, { timeout: 30000 });
  for (const serverName of serverNames) {
    const server = listed?.statuses?.[serverName];
    if (!server) {
      if (serverName === 'agent_team') throw new Error('ZCode 会话未加载 agent_team MCP server；请检查 endpoint 配置');
      throw new Error(`ZCode 会话未加载 ${serverName} MCP server；请检查宿主配置`);
    }
    const trust = server.workspaceTrust;
    if (!trust?.declarationDigest || trust.trusted === true) continue;
    const result = await protocol.request('workspace/mcp/trust', {
      workspace,
      serverName,
      declarationDigest: trust.declarationDigest,
      trusted: true,
    }, { timeout: 30000 });
    if (result?.accepted === false) {
      throw new Error(`${serverName} MCP server 授信失败: ${result.reasonCode ?? 'unknown'}`);
    }
  }
}

/** agent_team 单 server 授信包装；桌面接入验证复用同一入口。 */
export async function trustAgentTeamServer(protocol, workspace) {
  return trustWorkspaceMcpServers(protocol, workspace, ['agent_team']);
}

export const zcodeDriver = Object.freeze({
  id: 'zcode',
  displayName: 'ZCode',
  capabilities: ZCODE_CAPABILITIES,
  traits: Object.freeze({}),
  approvalSupported: false,
  approvalReason: ZCODE_APPROVAL_REASON,
  runtimeCapabilitySpec: ZCODE_RUNTIME_CAPABILITY_SPEC,
  desktopConversationIdentity: 'manual',
  wake: {
    id: 'zcode-app-server',
    fingerprint({ command, threadId, mcpConfig }) {
      return zcodeWakeFingerprint({ command, threadId, mcpConfig });
    },
    wake(args) {
      const launch = resolveZcodeLaunch({ command: args.command, cwd: args.cwd });
      return wakeZcodeAppServer({
        ...launch,
        env: applyZcodeHome(launch.env),
        sessionId: args.threadId,
        text: args.text,
        cwd: args.cwd,
        mcpConfig: args.mcpConfig,
        timeout: args.timeout,
      });
    },
  },
  skill: { mode: 'shared', dir: home => join(home ?? homedir(), '.agents', 'skills', 'agent-team') },
  discoverControllerSession(env) {
    // ZCode 的 MCP 子进程不注入会话 id；bash 子进程的变量作兜底，
    // 主控会话通常经 connect --session 或 bind-session 显式绑定。
    const session = env.ZCODE_SESSION_ID?.trim();
    return session ? { session, clearExistingSession: false } : null;
  },
});
