import { exchange } from '../../host-runtime/probe.mjs';

export function initializeClaude(command, { configDirectory, ...options } = {}) {
  return exchange(command, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--setting-sources', 'user', '--settings', JSON.stringify({ disableAllHooks: true }),
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} }),
    '--tools', '', '--permission-mode', 'dontAsk', '--no-session-persistence',
  ], {
    ...options,
    env: { ...process.env, ...(configDirectory ? { CLAUDE_CONFIG_DIR: configDirectory } : {}) },
    initial: { type: 'control_request', request_id: 'agent-team-probe', request: { subtype: 'initialize' } },
    receive(line) {
      const row = JSON.parse(line);
      if (row.type === 'assistant') throw new Error('检测收到意外模型消息');
      if (row.type !== 'control_response' || row.response?.request_id !== 'agent-team-probe') return;
      if (row.response.subtype !== 'success') throw new Error(row.response.error || 'Claude 初始化失败');
      return row.response.response ?? {};
    },
  });
}

export async function probeClaude(command, options = {}) {
  const initialized = await initializeClaude(command, options);
  if (!Array.isArray(initialized.models) || !initialized.models.length) {
    throw new Error('Claude 未提供可用模型目录，请检查宿主版本与配置');
  }
  return { connected: true };
}
