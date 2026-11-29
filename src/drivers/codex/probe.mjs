import { exchange } from '../../host-runtime/probe.mjs';
import { version } from '../../version.mjs';

export function probeCodex(command, options = {}) {
  return exchange(command, ['app-server', '--stdio'], {
    ...options,
    initial: { id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-team-probe', version }, capabilities: {} } },
    receive(line, send) {
      const row = JSON.parse(line);
      if (row.id === 1) {
        if (row.error || !row.result) throw new Error(row.error?.message || 'Codex 初始化响应无效');
        send({ method: 'initialized' });
        send({ id: 2, method: 'model/list', params: { limit: 100, includeHidden: false } });
      }
      if (row.id === 2) {
        if (row.error || !Array.isArray(row.result?.data) || !row.result.data.length) {
          throw new Error(row.error?.message || 'Codex 模型响应无效');
        }
        return { connected: true };
      }
    },
  });
}
