import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_SERVER_NAME, sandboxMode } from '../../host-core/policy-core.mjs';
import { mcpConfig } from '../../host-runtime/transports/mcp-config.mjs';

/** DSH mcp-client 的公开工具名前缀：mcp__<server>__；serverName 受限字符集，无需哈希后缀。 */
export function dshMcpToolPrefix(serverName) {
  if (typeof serverName !== 'string' || !MCP_SERVER_NAME.test(serverName)) return null;
  return `mcp__${serverName}__`;
}

export function writeDshPatchFile(directory, socketPath, endpoint, turnId, execution) {
  const dir = resolve(directory, 'endpoints', endpoint.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = mcpConfig({ socketPath, endpoint, turnId });
  const dshPath = resolve(dir, 'dsh.patch.json');
  const overlay = [{
    insert: [{
      id: 'agent-team-mcp',
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: 'agent_team',
        transport: 'stdio',
        ...config,
        failOnStartupError: true,
        reconnect: { enabled: false },
      },
    }],
  }];
  if (execution) {
    // dsh ≥0.2.2-rc.1 移除了 tools.mode（"Removed. Mount a native or PTC tool
    // executor instead."），原生执行器由 base 默认挂载；再传 native 会使整个
    // tools 行校验失败，连带 agent-loop 等必需插件不激活（no agent factory）。
    overlay.push(
      { id: 'session-persistence-jsonl', config: { root: resolve(directory, 'host-sessions', 'dsh') } },
      { id: 'storage-json', config: { root: resolve(directory, 'host-storage', 'dsh') } },
      { id: 'sandbox-policy', config: { mode: sandboxMode(execution.mode), workspaceRoot: execution.workspace } },
      { id: 'approval', config: { policy: 'never' } },
      { id: 'permission', config: { presets: { team: { sandbox: sandboxMode(execution.mode), approval: 'never' } }, defaultPreset: 'team' } },
    );
    if (execution.modelSelection?.model) {
      if (!execution.modelSelection.model_provider) throw new Error('DSH角色模型缺少model_provider');
      overlay.push({
        id: 'agent-default-model',
        config: {
          provider: execution.modelSelection.model_provider,
          model: execution.modelSelection.model,
          ...(execution.modelSelection.reasoning_effort
            ? { reasoningEffort: execution.modelSelection.reasoning_effort }
            : {}),
        },
      });
    }
    overlay.push(
      { insert: [{ id: 'agent-team-policy', name: fileURLToPath(new URL('./policy.mjs', import.meta.url)), config: execution }] },
      { insert: [{ id: 'agent-team-model-observer', name: fileURLToPath(new URL('./model-observer.mjs', import.meta.url)) }] },
      { insert: [{ id: 'agent-team-telemetry-observer', name: fileURLToPath(new URL('./telemetry-observer.mjs', import.meta.url)) }] },
    );
  }
  writeFileSync(dshPath, JSON.stringify(overlay), { mode: 0o600 });
  return dshPath;
}
