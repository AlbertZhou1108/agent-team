import { fileURLToPath } from 'node:url';
import { nodeRunner } from '../../runtime.mjs';

export const cliPath = fileURLToPath(new URL('../../cli.mjs', import.meta.url));

/**
 * MCP server 的启动命令会被写进宿主配置，由宿主自己的进程 spawn。
 * runner 可注入，便于在契约测试里覆盖 Electron 分支。
 */
export function mcpConfig({ socketPath, endpoint, turnId, runner = nodeRunner(), cli = cliPath }) {
  return {
    command: runner.command,
    args: ['--disable-warning=ExperimentalWarning', cli, 'mcp', '--socket', socketPath, '--endpoint', endpoint.id],
    env: { ...runner.env, AGENT_TEAM_KEY: endpoint.key, AGENT_TEAM_TURN: turnId },
  };
}
