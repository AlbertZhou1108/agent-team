import { createInterface } from 'node:readline';
import { spawnHost, stopHost } from './transports/subprocess.mjs';

export { probeCodex } from '../drivers/codex/probe.mjs';
export { initializeClaude, probeClaude } from '../drivers/claude/probe.mjs';

// A probe owns its process. Completion (including cancellation) always waits for teardown.
export async function exchange(command, args, { initial, receive, signal, timeout = 20000, cwd, env, waitForExit = false } = {}) {
  signal?.throwIfAborted();
  const child = spawnHost(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  let timer, failure, cleanupFailure, value, bytes = 0, stderr = '', lines, rejectPending, received;
  const abort = () => rejectPending(signal.reason ?? new Error('检测已取消'));
  try {
    value = await new Promise((resolve, reject) => {
      rejectPending = reject;
      timer = setTimeout(() => reject(new Error('宿主通信检测超时')), timeout);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      const send = message => child.stdin.write(JSON.stringify(message) + '\n');
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) reject(new Error('宿主检测输出过大'));
      });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); bytes += chunk.length; if (bytes > 2 * 1024 * 1024) reject(new Error('宿主检测输出过大')); });
      child.on('error', reject);
      child.on('close', code => {
        if (waitForExit && code === 0 && received !== undefined) resolve(received);
        else reject(new Error(stderr.trim() || `宿主在完成检测前退出 (${code})`));
      });
      lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        if (!line.trim()) return;
        try {
          const result = receive(line, send);
          if (result !== undefined) { received = result; if (!waitForExit) resolve(result); }
        } catch (error) { reject(error); }
      });
      if (initial) send(initial);
    });
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    lines?.close();
    child.stdin?.end();
    try { await stopHost(child); }
    catch (error) { cleanupFailure = error; }
  }
  if (cleanupFailure) throw new Error('无法确认检测进程已停止', { cause: cleanupFailure });
  if (failure) throw failure;
  return value;
}

export function connectionProbe(lifecycle, probe) {
  let pending, previous, controller;
  return {
    connectionStatus: () => pending ? { status: 'checking' } : previous ?? { status: 'unchecked' },
    async cancelProbe() { controller?.abort(new Error('检测已取消')); await pending; },
    probeConnection() {
      if (!pending) {
        controller = new AbortController();
        pending = (async () => {
          const installed = await lifecycle.checkStatus();
          if (installed.status !== 'available' || installed.installing) return installed;
          controller.signal.throwIfAborted();
          await probe(controller.signal);
          return { status: 'available' };
        })().catch(error => ({ status: 'error', reason: error.message }))
          .then(value => { previous = value; return value; })
          .finally(() => { pending = null; });
      }
      return pending;
    },
  };
}
