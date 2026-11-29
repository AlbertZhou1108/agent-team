import { writeClaudeMcpFile, claudeMcpServersConfig } from '../drivers/claude/policy.mjs';
import { writeDshPatchFile } from '../drivers/dsh/policy-config.mjs';
import { cliPath, mcpConfig } from './transports/mcp-config.mjs';
import { summarizeHostStderr, runJsonProcess } from './transports/stream-cli.mjs';

export { cliPath, mcpConfig, summarizeHostStderr, runJsonProcess, claudeMcpServersConfig };

export function writeMcpFiles(directory, socketPath, endpoint, turnId, execution, { browserServers = [] } = {}) {
  const claude = writeClaudeMcpFile(directory, socketPath, endpoint, turnId, { browserServers });
  const dsh = writeDshPatchFile(directory, socketPath, endpoint, turnId, execution);
  return { claude, dsh };
}
