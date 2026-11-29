import { buildHostCapabilitiesPayload } from '../host-core/capabilities.mjs';
import { evaluateVersionGate } from '../host-core/version-gate.mjs';
import { createCliLifecycle, runCommand } from './lifecycle.mjs';

/**
 * 宿主控制面健康监控器：统一收敛 CLI 发现、SemVer 版本门禁、单飞通信探活、
 * 自动安装状态及 6 维能力快照投影。
 */
export function createManagedHostMonitor({
  adapter,
  configuredCommand,
  setCommand,
  versionGate = null,
  probe = null,
  customLifecycle = null,
  runtimeCapabilitySpec = null,
  lifecycleOptions = {},
} = {}) {
  let latestVersionOutput = null;

  const baseRun = lifecycleOptions.run ?? runCommand;
  const instrumentedRun = async (command, args, timeout) => {
    const output = await baseRun(command, args, timeout);
    if (Array.isArray(args) && args.length === 1 && args[0] === '--version') {
      latestVersionOutput = output;
    }
    return output;
  };

  const lifecycle = customLifecycle ?? createCliLifecycle(adapter, configuredCommand, setCommand, {
    ...lifecycleOptions,
    run: instrumentedRun,
  });

  let pendingCheck = null;

  function checkStatus() {
    if (!pendingCheck) {
      pendingCheck = (async () => {
        latestVersionOutput = null;
        const status = await lifecycle.checkStatus();
        if (status?.status !== 'available' || !versionGate) {
          return status;
        }
        const evaluated = evaluateVersionGate(latestVersionOutput ?? '', versionGate);
        if (evaluated.status === 'unsupported') {
          return {
            ...status,
            status: 'error',
            reason: evaluated.warning,
            ...(evaluated.version ? { version: evaluated.version } : {}),
            versionStatus: 'unsupported',
            versionWarning: evaluated.warning,
          };
        }
        return {
          ...status,
          ...(evaluated.version ? { version: evaluated.version } : {}),
          versionStatus: evaluated.status,
          ...(evaluated.warning ? { versionWarning: evaluated.warning } : {}),
        };
      })().finally(() => {
        pendingCheck = null;
      });
    }
    return pendingCheck;
  }

  let pendingProbe = null;
  let previousProbe = null;
  let probeController = null;

  return {
    installationStatus: () => lifecycle.installationStatus?.() ?? { installing: false },
    checkStatus,
    install: (...args) => lifecycle.install(...args),
    connectionStatus: () => (pendingProbe ? { status: 'checking' } : previousProbe ?? { status: 'unchecked' }),
    async cancelProbe() {
      const active = pendingProbe;
      const controller = probeController;
      pendingProbe = null;
      probeController = null;
      controller?.abort(new Error('检测已取消'));
      await active;
    },
    probeConnection() {
      if (!probe) {
        return Promise.resolve({ status: 'error', reason: '该适配器不支持通信检测' });
      }
      if (!pendingProbe) {
        const controller = new AbortController();
        probeController = controller;
        const currentProbe = (async () => {
          const installed = await checkStatus();
          if (installed.status !== 'available' || installed.installing) return installed;
          controller.signal.throwIfAborted();
          await probe(controller.signal);
          return {
            status: 'available',
            ...(installed.version ? { version: installed.version } : {}),
            ...(installed.versionStatus ? { versionStatus: installed.versionStatus } : {}),
            ...(installed.versionWarning ? { versionWarning: installed.versionWarning } : {}),
          };
        })()
          .catch(error => ({ status: 'error', reason: error?.message ?? String(error) }))
          .then(value => {
            previousProbe = value;
            return value;
          })
          .finally(() => {
            if (pendingProbe === currentProbe) {
              pendingProbe = null;
              probeController = null;
            }
          });
        pendingProbe = currentProbe;
      }
      return pendingProbe;
    },
    capabilitiesPayload() {
      return buildHostCapabilitiesPayload({ runtimeSpec: runtimeCapabilitySpec });
    },
  };
}
