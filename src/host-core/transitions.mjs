/**
 * 纯函数会话配置变更预判（零 I/O）。
 *
 * 把运行期中途才爆出的前置规则（附件资格、项目模式 shell 必需性、不可变会话配置变更、
 * 热切换模型/思考强度复用）收敛为确定性迁移动作：`reuse` / `reconfigure_in_place` /
 * `require_reset` / `reject`。
 */
import { isDeepStrictEqual } from 'node:util';
import { panelAttachmentsAllowed } from './policy-core.mjs';

export const TRANSITION_ACTIONS = Object.freeze({
  REUSE: 'reuse',
  RECONFIGURE_IN_PLACE: 'reconfigure_in_place',
  REQUIRE_RESET: 'require_reset',
  REJECT: 'reject',
});

export function sameSessionConfiguration(previousSignature, nextSignature) {
  try {
    // JSON object order is not a tool or policy change. Tool order is also immaterial.
    const before = JSON.parse(previousSignature);
    const after = JSON.parse(nextSignature);
    return isDeepStrictEqual(before.config, after.config)
      && Array.isArray(before.tools)
      && isDeepStrictEqual([...before.tools].sort(), [...after.tools].sort());
  } catch {
    return false;
  }
}

export function evaluateSessionTransition({
  endpoint,
  policy,
  previousPolicy = null,
  nextSignature = null,
  attachments = null,
  rules = {},
} = {}) {
  if (Array.isArray(attachments) && attachments.length > 0) {
    if (rules.supportsAttachments === false) {
      return {
        action: TRANSITION_ACTIONS.REJECT,
        reason: rules.attachmentsUnsupportedReason ?? '当前宿主会话暂不支持附件输入',
      };
    }
    if (!panelAttachmentsAllowed(policy)) {
      return {
        action: TRANSITION_ACTIONS.REJECT,
        reason: '当前会话模式不支持附件输入',
      };
    }
  }

  if (rules.requiresShellForProject && policy?.mode !== 'communication' && !policy?.allowShell) {
    return {
      action: TRANSITION_ACTIONS.REJECT,
      reason: rules.noShellRejectReason ?? '当前宿主项目操作需要允许沙箱命令；请调整群策略或成员安排',
    };
  }

  if (endpoint?.session && rules.enforceImmutableSignature && nextSignature) {
    if (!sameSessionConfiguration(previousPolicy?.signature, nextSignature)) {
      return {
        action: TRANSITION_ACTIONS.REQUIRE_RESET,
        reason: rules.resetRequiredReason ?? '宿主会话工具配置已变更或尚未验证；请由用户reset-session后重新建立，不会静默切换会话',
      };
    }
  }

  if (endpoint?.session && rules.supportsInPlaceModelOverride) {
    return { action: TRANSITION_ACTIONS.RECONFIGURE_IN_PLACE, reason: null };
  }

  return { action: TRANSITION_ACTIONS.REUSE, reason: null };
}
