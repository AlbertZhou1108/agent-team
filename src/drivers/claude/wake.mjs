import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawnHost, stopHost } from '../../host-runtime/transports/subprocess.mjs';

const MAX_WAKE_OUTPUT_BYTES = 32 * 1024 * 1024;

function claudeConfigDir(configDirectory) {
  return configDirectory?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
}

export function claudeWakeFingerprint({ command, threadId, mcpConfig, configDirectory } = {}) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    command,
    threadId,
    mcp: {
      command: mcpConfig?.command ?? null,
      args: mcpConfig?.args ?? [],
      envKeys: Object.keys(mcpConfig?.env ?? {}).sort(),
    },
  }));
  const settingsFile = join(claudeConfigDir(configDirectory), 'settings.json');
  try {
    hash.update(readFileSync(settingsFile));
    hash.update(String(statSync(settingsFile).size));
  } catch {
    hash.update('config-unavailable');
  }
  return hash.digest('hex');
}

function writeWakeMcpConfig(mcpConfig) {
  if (!mcpConfig?.command || !Array.isArray(mcpConfig.args)) return null;
  const directory = mkdtempSync(join(tmpdir(), 'agent-team-claude-wake-'));
  const file = join(directory, 'mcp.json');
  const entry = {
    command: mcpConfig.command,
    args: [...mcpConfig.args],
    ...(mcpConfig.env && Object.keys(mcpConfig.env).length ? { env: { ...mcpConfig.env } } : {}),
  };
  writeFileSync(file, JSON.stringify({ mcpServers: { agent_team: entry } }), { mode: 0o600 });
  return { directory, file };
}

/**
 * Claude Code CLI 主动唤醒驱动（`claude-cli-resume`）：
 * 每回合启动一次无头 `claude -p --resume <threadId> --output-format stream-json --verbose`，
 * 在保留用户既有 Claude 配置的前提下叠加写入 `mcpServers.agent_team`，等待回合结束。
 * 注意：仅适用于带会话 ID 的 CLI 主控；Claude Desktop 仍遵循 ADR 0011 保持 Pull-only。
 */
export async function wakeClaudeSession({
  command = 'claude',
  threadId,
  text,
  cwd,
  mcpConfig,
  timeout = 8 * 60 * 1000,
  env,
  configDirectory,
} = {}) {
  if (!threadId) return { supported: false, reason: '缺少 controller session' };
  if (!text?.trim()) throw new Error('主动唤醒正文为空');

  const fingerprint = claudeWakeFingerprint({ command, threadId, mcpConfig, configDirectory });
  const mcpOverlay = writeWakeMcpConfig(mcpConfig);

  try {
    const args = [
      '-p',
      '--resume', threadId,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'dontAsk',
      ...(mcpOverlay ? ['--mcp-config', mcpOverlay.file] : []),
      '--allowedTools', 'mcp__agent_team__*',
      '--',
      text,
    ];
    const child = spawnHost(command, args, {
      ...(cwd ? { cwd } : {}),
      env: {
        ...process.env,
        ...(configDirectory ? { CLAUDE_CONFIG_DIR: configDirectory } : {}),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdin.on('error', () => {});
    child.stdin.end();

    let stderr = '';
    let sessionId = threadId;
    let resultRow = null;
    let failure = null;
    let bytes = 0;

    const timer = setTimeout(() => {
      failure = new Error('Claude Code 主动唤醒超时');
      stopHost(child).catch(() => {});
    }, timeout);

    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    createInterface({ input: child.stdout }).on('line', line => {
      bytes += Buffer.byteLength(line);
      if (bytes > MAX_WAKE_OUTPUT_BYTES) {
        failure ??= new Error('唤醒回合输出超过 32 MiB');
        stopHost(child).catch(() => {});
        return;
      }
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (row.session_id) sessionId = row.session_id;
      if (row.type === 'result') resultRow = row;
    });

    let exitCode;
    try {
      exitCode = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', code => resolve(code));
      });
    } finally {
      clearTimeout(timer);
    }

    if (failure) {
      stopHost(child).catch(() => {});
      return {
        supported: true,
        state: 'failed',
        mode: 'claude',
        reason: failure.message,
        fingerprint,
        sessionId,
      };
    }

    if (exitCode !== 0 || !resultRow || resultRow.is_error === true || resultRow.subtype !== 'success') {
      const errors = Array.isArray(resultRow?.errors) ? resultRow.errors.filter(Boolean).join('; ') : '';
      const resultText = typeof resultRow?.result === 'string' && resultRow.result.trim() ? resultRow.result.trim() : '';
      const reason = errors
        || resultText
        || stderr.trim()
        || (resultRow?.subtype ? `Claude Code 回合结束原因：${resultRow.subtype}` : `Claude Code 退出 (${exitCode ?? 'unknown'})`);
      return {
        supported: true,
        state: 'failed',
        mode: 'claude',
        reason,
        fingerprint,
        sessionId,
      };
    }

    return {
      supported: true,
      state: 'started',
      mode: 'claude',
      fingerprint,
      sessionId,
      ...(typeof resultRow.result === 'string' ? { response: resultRow.result } : {}),
    };
  } finally {
    if (mcpOverlay) {
      rmSync(mcpOverlay.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}
