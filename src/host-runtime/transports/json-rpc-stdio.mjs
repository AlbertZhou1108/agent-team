import { createInterface } from 'node:readline';
import { spawnHost, stopHost } from './subprocess.mjs';

/**
 * 通用行分隔 stdio JSON-RPC 客户端底座。
 *
 * 供 Codex app-server、ZCode app-server（及桌面/探活连接）共用：
 * 统一处理自增请求 ID、超时清理、stderr 环形截断缓冲、服务端反向请求应答与
 * 进程意外退出时的全量 pending 拒绝。
 */
export function createJsonRpcStdioTransport({
  command,
  args = [],
  env,
  cwd,
  spawn = spawnHost,
  stderrLimit = 8000,
  onNotification,
  onRequest,
  onLine,
  onExit,
  exitErrorMessage,
} = {}) {
  const child = spawn(command, args, {
    ...(cwd ? { cwd } : {}),
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.on('error', () => {});

  let stderr = '';
  let nextId = 0;
  let exitFailure = null;
  let stopped = false;
  const pending = new Map();

  const send = value => {
    if (!stopped && child.stdin?.writable) {
      child.stdin.write(JSON.stringify(value) + '\n');
    }
  };

  child.stderr?.on('data', chunk => {
    stderr = (stderr + chunk.toString()).slice(-stderrLimit);
  });

  const settleExit = failure => {
    if (exitFailure !== null) return false;
    exitFailure = failure;
    for (const [id, entry] of [...pending]) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(exitFailure);
    }
    onExit?.(exitFailure);
    return true;
  };

  child.on('error', error => {
    settleExit(error);
  });

  child.on('exit', (code, signal) => {
    const message = typeof exitErrorMessage === 'function'
      ? exitErrorMessage({ code, signal, stderr })
      : `JSON-RPC 宿主退出 (${code ?? signal})${stderr.trim() ? `：${stderr.trim()}` : ''}`;
    settleExit(new Error(message));
  });

  const lines = createInterface({ input: child.stdout });
  lines.on('line', async line => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return;
    }
    try {
      if (onLine) {
        const handled = await onLine(row);
        if (handled === true) return;
      }
      if ('id' in row && !row.method) {
        const entry = pending.get(row.id);
        if (!entry) return;
        pending.delete(row.id);
        clearTimeout(entry.timer);
        if (row.error) entry.reject(new Error(row.error.message ?? 'JSON-RPC 请求失败'));
        else entry.resolve(row.result);
        return;
      }
      if ('id' in row && row.method) {
        if (!onRequest) {
          send({ id: row.id, error: { code: -32601, message: 'Method not supported' } });
          return;
        }
        try {
          const result = await onRequest(row.method, row.params ?? {}, row);
          if (result && typeof result === 'object' && result.__jsonRpcError) {
            send({ id: row.id, error: result.__jsonRpcError });
          } else {
            send({ id: row.id, result: result ?? {} });
          }
        } catch (error) {
          send({ id: row.id, error: { code: -32000, message: error?.message ?? 'Request handler failed' } });
        }
        return;
      }
      await onNotification?.(row);
    } catch (error) {
      settleExit(error instanceof Error ? error : new Error(String(error)));
    }
  });

  return {
    child,
    send,
    notify(method, params) {
      send({ method, params });
    },
    request(method, params, { timeout, runtimeUnknownOnTimeout = false } = {}) {
      if (stopped) {
        const closedError = new Error(`${method} 请求无法发送：传输已关闭`);
        if (runtimeUnknownOnTimeout) closedError.runtimeUnknown = true;
        return Promise.reject(closedError);
      }
      if (exitFailure !== null) return Promise.reject(exitFailure);
      if (!child.stdin?.writable) {
        const closedError = new Error(`${method} 请求无法发送：传输已关闭`);
        if (runtimeUnknownOnTimeout) closedError.runtimeUnknown = true;
        return Promise.reject(closedError);
      }
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        let timer = null;
        if (timeout) {
          timer = setTimeout(() => {
            if (!pending.delete(id)) return;
            const error = new Error(`${method} 请求超时`);
            if (runtimeUnknownOnTimeout) error.runtimeUnknown = true;
            reject(error);
          }, timeout);
        }
        pending.set(id, {
          resolve: value => {
            clearTimeout(timer);
            pending.delete(id);
            resolve(value);
          },
          reject: error => {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
          },
          timer,
        });
        send({ id, method, params });
      });
    },
    stderr: () => stderr,
    isAlive: () => !stopped && exitFailure === null && child.exitCode === null && child.signalCode === null,
    fail(error) {
      settleExit(error);
    },
    async stop() {
      stopped = true;
      lines.close();
      try {
        return await stopHost(child);
      } finally {
        settleExit(new Error('JSON-RPC 传输已停止'));
      }
    },
  };
}
