import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeRuntimeCapabilitySpec } from '../../host-core/capabilities.mjs';

/**
 * 桌面应用类主控（WorkBuddy）：框架不启动它，也没有注入接口，所以只声明
 * "能收发、能观察"。执行能力全为 false——它不接派单，也不产出遥测。
 */
export const WORKBUDDY_CAPABILITIES = Object.freeze({
  'session.deliver': true,
  'turn.observe': true,
  'exec.read': false,
  'exec.write': false,
  'exec.shell': false,
  'user.elicit': false,
  'user.notify': false,
  'telemetry.tokens.direct': false,
  'telemetry.tokens.derived': false,
  'telemetry.turn_time': false,
  'telemetry.context_window': false,
});

const WORKBUDDY_APPROVAL_REASON = 'WorkBuddy 为外部桌面主控，不支持框架侧工具审批';

export const WORKBUDDY_RUNTIME_CAPABILITY_SPEC = normalizeRuntimeCapabilitySpec({
  browserMode: 'unsupported',
  worktreeSupported: false,
  toolApprovalSupported: false,
  toolApprovalReason: WORKBUDDY_APPROVAL_REASON,
});

export const workbuddyDriver = Object.freeze({
  id: 'workbuddy',
  displayName: 'WorkBuddy',
  capabilities: WORKBUDDY_CAPABILITIES,
  traits: Object.freeze({}),
  approvalSupported: false,
  approvalReason: WORKBUDDY_APPROVAL_REASON,
  runtimeCapabilitySpec: WORKBUDDY_RUNTIME_CAPABILITY_SPEC,
  skill: { mode: 'copy', dir: home => join(home ?? homedir(), '.workbuddy', 'skills', 'agent-team') },
});
