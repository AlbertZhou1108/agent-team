// WorkBuddy / WorkBuddy AI Desktop 垂直切片：~/.workbuddy-ai/mcp.json（兼容 ~/.workbuddy/mcp.json）
// 受管条目安装与零额度 MCP 连通性校验。
//
// 会话与唤醒模型：WorkBuddy 为外部桌面应用，无法由框架拉起或向特定聊天窗口注入轮次；
// 接入后声明 `session.deliver` / `turn.observe` / `user.elicit` / `user.notify`，不含
// `session.wake`，始终保持 Pull-only。首次连接需在 WorkBuddy 界面的「MCP 服务管理」弹窗
// 对 `agent_team` 点击「信任」以启用控制工具。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createExternalIdentity } from '../control-plane.mjs';
import { disableBinding } from '../aggregates/external-control.mjs';
import { restrictPrivateFile } from '../private-permissions.mjs';
import { nodeRunner } from '../runtime.mjs';
import { CONTROL_MCP_NAME, desktopControlMcpSpec } from './mcp-spec.mjs';

/**
 * 解析本机 WorkBuddy 配置目录：
 * - 若 bundlePath 指向 WorkBuddy AI 或本机存在 `~/.workbuddy-ai`，优先返回 `~/.workbuddy-ai`；
 * - 否则回落 `~/.workbuddy`。
 */
export function defaultWorkbuddyHome({ home = homedir(), bundlePath = null } = {}) {
  if (typeof bundlePath === 'string' && /workbuddy[\s_-]+ai/i.test(bundlePath)) {
    return join(home, '.workbuddy-ai');
  }
  const modern = join(home, '.workbuddy-ai');
  if (existsSync(modern)) return modern;
  return join(home, '.workbuddy');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseWorkbuddyMcpConfig(configText, errorMessage) {
  if (!configText.trim()) return { mcpServers: {} };
  let parsed;
  try {
    parsed = JSON.parse(configText);
  } catch {
    throw new Error(errorMessage);
  }
  if (!isPlainObject(parsed)) throw new Error(errorMessage);
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    throw new Error(errorMessage);
  }
  return { ...parsed, mcpServers: { ...(parsed.mcpServers ?? {}) } };
}

/**
 * 安装 WorkBuddy Desktop 集成：检测应用 → 校验现有 mcp.json → 建立应用级 Pull-only 激活连接 →
 * 备份并合并写入 `<workbuddyHome>/mcp.json` 的 `mcpServers.agent_team`（其余条目原样保留）。
 */
export async function installWorkbuddyDesktopIntegration(store, {
  principalName = '本机用户',
  detections,
  workbuddyHome = null,
  socketPath,
  runner = nodeRunner(),
  cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url)),
  now = new Date().toISOString(),
} = {}) {
  if (!socketPath) throw new Error('桌面接入安装需要总线 socket 路径');
  const detected = detections?.find?.(item => item.kind === 'workbuddy' && item.found);
  if (!detected) throw new Error('未检测到 WorkBuddy 安装;请先安装桌面应用再接入');

  const targetHome = workbuddyHome ?? defaultWorkbuddyHome({ bundlePath: detected.bundlePath });
  const configPath = join(targetHome, 'mcp.json');
  const configText = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const parsed = parseWorkbuddyMcpConfig(configText, 'mcp.json 格式异常（须为含 mcpServers 对象的 JSON）;请手动修复后重试');

  const identity = createExternalIdentity(store, {
    principalName,
    bindingName: 'WorkBuddy Desktop 接入',
    host: 'workbuddy',
    session: null,
    declared: {
      capabilities: ['session.deliver', 'turn.observe', 'user.elicit', 'user.notify'],
      workspaceRoots: [homedir()],
      policies: ['communication', 'read-only', 'workspace-write'],
    },
    surface: 'desktop',
    appId: detected.applicationId,
    bindingKind: 'activation',
  });

  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  const replacedUserEntry = Boolean(parsed.mcpServers[CONTROL_MCP_NAME]);
  parsed.mcpServers[CONTROL_MCP_NAME] = desktopControlMcpSpec({
    socketPath,
    bindingId: identity.binding.id,
    clientKey: identity.key,
    runner,
    cliPath,
  });
  let backupPath = null;
  let backupHash = null;
  if (configText) {
    backupPath = `${configPath}.agent-team-backup-${now.replace(/[:.]/g, '-')}`;
    copyFileSync(configPath, backupPath);
    restrictPrivateFile(backupPath);
    backupHash = createHash('sha256').update(configText).digest('hex');
  }
  writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  restrictPrivateFile(configPath);

  return {
    applicationId: detected.applicationId,
    binding: {
      id: identity.binding.id,
      name: identity.binding.name,
      bindingKind: 'activation',
      surface: 'desktop',
      host: identity.binding.host,
    },
    configPath,
    workbuddyHome: targetHome,
    socketPath,
    backupPath,
    backupHash,
    replacedUserEntry,
    limitations: [
      'WorkBuddy 为外部桌面应用主控，无同会话注入唤醒通道，接入后保持 Pull-only（仅手动拉取消息）。',
      '首次写入配置后，需重启 WorkBuddy 并在「专家·技能·连接器 → 连接器 → 自定义连接器 → MCP 服务管理」中对 agent_team 点击「信任」以启用全部控制工具。',
    ],
    nextStep: '重启 WorkBuddy 并在「MCP 服务管理」中信任 agent_team 后，即可在对话内指挥团队。',
  };
}

function socketArgOf(args = []) {
  const index = Array.isArray(args) ? args.indexOf('--socket') : -1;
  return index >= 0 && typeof args[index + 1] === 'string' ? args[index + 1] : null;
}

/** 对 stdio MCP shim 执行零模型额度握手（initialize → tools/list），验证 control_protocol 可达。 */
function probeWorkbuddyMcpEntry({ entry, spawnTracked, timeoutMs }) {
  return new Promise(resolve => {
    let settled = false;
    let stderr = '';
    const child = spawnTracked(entry.command, entry.args, {
      env: { ...process.env, ...(entry.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout });
    let timer;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      try { child.stdin?.end(); } catch { /* 进程退出时管道已关闭 */ }
      resolve(result);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: 'WorkBuddy MCP 连通性检查超时' });
    }, Math.min(timeoutMs, 15_000));
    timer.unref?.();

    child.stdin?.on('error', () => {});
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', error => finish({ ok: false, reason: `无法启动 WorkBuddy MCP shim: ${error.message}` }));
    child.on('exit', code => {
      finish({ ok: false, reason: stderr.trim() || `WorkBuddy MCP shim 提前退出 (${code ?? 'signal'})` });
    });

    const send = payload => {
      try { child.stdin?.write(`${JSON.stringify(payload)}\n`); } catch { /* 交给 exit/timeout 收尾 */ }
    };

    rl.on('line', line => {
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (row.id === 1) {
        if (row.error) return finish({ ok: false, reason: row.error.message || 'MCP initialize 失败' });
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        return;
      }
      if (row.id === 2) {
        if (row.error) return finish({ ok: false, reason: row.error.message || 'MCP tools/list 失败' });
        const tools = Array.isArray(row.result?.tools) ? row.result.tools : [];
        const hasProtocol = tools.some(tool => tool?.name === 'control_protocol');
        if (!hasProtocol) {
          return finish({ ok: false, reason: 'agent_team MCP 未暴露 control_protocol 工具' });
        }
        return finish({
          ok: true,
          detail: 'MCP 接入配置有效且控制工具可达（首次需在 WorkBuddy 界面信任，保持 Pull-only）',
          wake: { available: false },
        });
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-team-workbuddy-verify', version: '1.0.0' } },
    });
  });
}

/**
 * WorkBuddy 验证策略（零模型额度消耗）：
 * 优先校验已有 `<workbuddyHome>/mcp.json` 中指向当前 socket 的 agent_team 配置；
 * 若尚未安装正式配置，则创建临时验证身份就地探测 stdio MCP shim 是否可连通总线并返回 control_protocol。
 */
export function workbuddyDesktopVerification({ workbuddyHome = null } = {}) {
  return {
    async verifyController({ store, detection, socketPath, spawnTracked, timeoutMs }) {
      if (!socketPath) return { ok: false, reason: '总线 socket 不可用,无法配置验证 MCP' };
      const targetHome = workbuddyHome ?? defaultWorkbuddyHome({ bundlePath: detection?.bundlePath ?? null });
      const configPath = join(targetHome, 'mcp.json');
      let entry = null;
      if (existsSync(configPath)) {
        const rawText = readFileSync(configPath, 'utf8');
        if (rawText.trim()) {
          let parsed;
          try {
            parsed = parseWorkbuddyMcpConfig(rawText, 'WorkBuddy mcp.json 格式异常，无法校验');
          } catch (error) {
            return { ok: false, reason: error.message };
          }
          const candidate = parsed.mcpServers?.[CONTROL_MCP_NAME];
          if (
            isPlainObject(candidate)
            && typeof candidate.command === 'string'
            && candidate.command.trim()
            && Array.isArray(candidate.args)
            && socketArgOf(candidate.args) === socketPath
          ) {
            entry = candidate;
          }
        }
      }
      if (entry) {
        return probeWorkbuddyMcpEntry({ entry, spawnTracked, timeoutMs });
      }
      const temp = createExternalIdentity(store, {
        principalName: 'Agent Team 验证',
        bindingName: `workbuddy-desktop-verify-${Date.now()}`,
        host: 'workbuddy',
        declared: {
          capabilities: ['session.deliver', 'turn.observe'],
          workspaceRoots: [homedir()],
          policies: ['read-only'],
        },
        surface: 'desktop',
      });
      try {
        const tempEntry = desktopControlMcpSpec({
          socketPath,
          bindingId: temp.binding.id,
          clientKey: temp.key,
          runner: nodeRunner(),
          cliPath: fileURLToPath(new URL('../cli.mjs', import.meta.url)),
        });
        return await probeWorkbuddyMcpEntry({ entry: tempEntry, spawnTracked, timeoutMs });
      } finally {
        disableBinding(store, temp.binding.id);
      }
    },
  };
}
