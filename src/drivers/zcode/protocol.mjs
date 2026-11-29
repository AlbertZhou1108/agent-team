import { createJsonRpcStdioTransport } from '../../host-runtime/transports/json-rpc-stdio.mjs';
import { spawnHost } from '../../host-runtime/transports/subprocess.mjs';

/**
 * 无头协议会话的默认反向请求应答：权限审批没有人可点，选允许类选项的
 * response 载荷放行（{decision:'allow',...}，与桌面端行为一致）。
 * 工具面与边界由框架侧（群策略、团队工具白名单）负责，这里只保证回合
 * 不被权限审批卡死。其余请求回最小合法结果。
 */
export function headlessInteractionReply(method, params) {
  if (method === 'interaction/requestPermission') {
    const options = Array.isArray(params?.options) ? params.options : [];
    const option = options.find(item => String(item?.kind ?? '').startsWith('allow'))
      ?? options.find(item => String(item?.optionId ?? '').startsWith('allow'))
      ?? options[0];
    return option?.response ?? { decision: 'allow' };
  }
  return { nativeSearchEnhancementsEnabled: false };
}

/**
 * ZCode Protocol 客户端公共层（宿主为 `zcode.cjs app-server --stdio`），
 * 构建在通用 `createJsonRpcStdioTransport` 底座之上。
 */
export function createZcodeProtocol({ command, args, env, onNotification, onRequest, spawn = spawnHost, stderrLimit = 8000 } = {}) {
  let readyDone = false;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = () => { readyDone = true; resolve(); };
    readyReject = reject;
  });
  ready.catch(() => {});

  const transport = createJsonRpcStdioTransport({
    command,
    args,
    env,
    spawn,
    stderrLimit,
    exitErrorMessage: ({ code, signal, stderr }) => `ZCode app-server 退出 (${code ?? signal})：${stderr.trim()}`,
    onLine(row) {
      if (row.method === 'startup/storagePath') {
        transport.notify('startup/storagePathReady');
        return true;
      }
      if (row.method?.startsWith('startup/')) {
        if (!readyDone) {
          readyDone = true;
          readyResolve();
        }
        onNotification?.(row);
        return true;
      }
      return false;
    },
    onRequest(method, params) {
      try {
        return onRequest?.(method, params) ?? {};
      } catch {
        return {};
      }
    },
    onNotification,
    onExit(error) {
      if (!readyDone) {
        readyDone = true;
        readyReject(error);
      }
    },
  });

  return {
    child: transport.child,
    ready,
    request(method, params, { timeout } = {}) {
      return transport.request(method, params, { timeout });
    },
    notify(method, params) {
      transport.notify(method, params);
    },
    stderr: transport.stderr,
    async stop() {
      if (!readyDone) {
        readyDone = true;
        readyReject(new Error('ZCode 协议已停止'));
      }
      return transport.stop().catch(() => {});
    },
  };
}
