import { onBeforeUnmount, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue';
import { toast } from 'vue-sonner';
import { ApiError } from '@/shared/api/client';
import type { PendingDirective } from '@/shared/api/raw-types';

const HOLD_HEARTBEAT_MS = 20_000;

export interface PendingDirectiveEditorHandlers {
  scopeKey?: MaybeRefOrGetter<string>;
  hold: (messageId: string, scope: string) => Promise<unknown>;
  releaseHold: (messageId: string, scope: string) => Promise<unknown>;
  saveEdit: (messageId: string, text: string, scope: string) => Promise<unknown>;
  withdraw: (messageId: string, scope: string) => Promise<unknown>;
  interrupt: (messageId: string, scope: string) => Promise<unknown>;
  onSettled?: (scope: string) => Promise<unknown> | void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyAccepted(error: unknown): boolean {
  return error instanceof ApiError
    && (error.status === 409 || error.status === 404)
    && (!error.code || error.code === 'ALREADY_ACCEPTED' || error.code === 'NO_PENDING_DIRECTIVE');
}

/**
 * 排队指令就地编辑与 Edit Hold 组合式状态：
 * - 进入编辑态时施加 Edit Hold（60s TTL），前端每 20s 心跳续期；
 * - 绑定作用域快照与代数令牌，切换团队/退出编辑态/卸载时按原作用域释放旧 Hold 并清理定时器；
 * - 遇到服务端 409（前序回合已接单）时平滑退出编辑态并提示。
 */
export function usePendingDirectiveEditor(
  pendingDirective: Ref<PendingDirective | null | undefined>,
  handlers: PendingDirectiveEditorHandlers,
) {
  const editingMessageId = ref<string | null>(null);
  const editDraft = ref('');
  const busy = ref(false);
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let editGeneration = 0;
  let activeHold: { messageId: string; scope: string } | null = null;

  const currentScope = () => toValue(handlers.scopeKey) ?? '';

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function exitEditLocal() {
    stopHeartbeat();
    editingMessageId.value = null;
    editDraft.value = '';
  }

  function releaseActiveHoldSilently() {
    const stale = activeHold;
    activeHold = null;
    if (!stale) return;
    void handlers.releaseHold(stale.messageId, stale.scope).catch(() => {});
  }

  async function handleConflict(error: unknown, fallbackTitle: string, scope: string) {
    if (isAlreadyAccepted(error)) {
      toast.info('指令已被主 Agent 接收执行');
      editGeneration += 1;
      activeHold = null;
      exitEditLocal();
      await handlers.onSettled?.(scope);
      return;
    }
    toast.error(fallbackTitle, { description: errorMessage(error) });
  }

  function startHeartbeat(messageId: string, scope: string, gen: number) {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (editGeneration !== gen || editingMessageId.value !== messageId || currentScope() !== scope) {
        stopHeartbeat();
        return;
      }
      void handlers.hold(messageId, scope).catch(async (error) => {
        if (editGeneration !== gen) return;
        if (isAlreadyAccepted(error)) {
          editGeneration += 1;
          activeHold = null;
          exitEditLocal();
          await handlers.onSettled?.(scope);
        }
      });
    }, HOLD_HEARTBEAT_MS);
  }

  async function startEdit(directive?: PendingDirective | null) {
    const target = directive ?? pendingDirective.value;
    if (!target || busy.value) return;
    const scope = currentScope();
    if (editingMessageId.value === target.messageId && activeHold?.scope === scope) return;

    releaseActiveHoldSilently();
    const gen = ++editGeneration;
    activeHold = { messageId: target.messageId, scope };
    busy.value = true;
    try {
      await handlers.hold(target.messageId, scope);
      if (
        editGeneration !== gen
        || currentScope() !== scope
        || pendingDirective.value?.messageId !== target.messageId
      ) {
        if (activeHold?.messageId === target.messageId && activeHold?.scope === scope) {
          releaseActiveHoldSilently();
        } else {
          void handlers.releaseHold(target.messageId, scope).catch(() => {});
        }
        return;
      }
      editingMessageId.value = target.messageId;
      editDraft.value = target.text;
      startHeartbeat(target.messageId, scope, gen);
    } catch (error) {
      if (editGeneration === gen && activeHold?.messageId === target.messageId && activeHold?.scope === scope) {
        activeHold = null;
        await handleConflict(error, '进入编辑失败', scope);
      }
    } finally {
      busy.value = false;
    }
  }

  async function cancelEdit() {
    const stale = activeHold;
    const targetId = stale?.messageId ?? editingMessageId.value;
    const scope = stale?.scope ?? currentScope();
    editGeneration += 1;
    activeHold = null;
    exitEditLocal();
    if (!targetId) return;
    try {
      await handlers.releaseHold(targetId, scope);
      await handlers.onSettled?.(scope);
    } catch (error) {
      if (!isAlreadyAccepted(error)) {
        toast.error('释放编辑锁定失败', { description: errorMessage(error) });
      } else {
        await handlers.onSettled?.(scope);
      }
    }
  }

  async function saveEdit() {
    const targetId = editingMessageId.value;
    const scope = activeHold?.scope ?? currentScope();
    if (!targetId || busy.value) return;
    const text = editDraft.value.trim();
    if (!text) {
      toast.error('指令内容不能为空；如需取消请点击撤回');
      return;
    }
    busy.value = true;
    try {
      await handlers.saveEdit(targetId, text, scope);
      editGeneration += 1;
      activeHold = null;
      exitEditLocal();
      await handlers.onSettled?.(scope);
    } catch (error) {
      await handleConflict(error, '保存修改失败', scope);
    } finally {
      busy.value = false;
    }
  }

  async function withdrawDirective(messageId?: string) {
    const targetId = messageId ?? pendingDirective.value?.messageId;
    const scope = currentScope();
    if (!targetId || busy.value) return;
    busy.value = true;
    try {
      await handlers.withdraw(targetId, scope);
      if (editingMessageId.value === targetId || activeHold?.messageId === targetId) {
        editGeneration += 1;
        activeHold = null;
        exitEditLocal();
      }
      await handlers.onSettled?.(scope);
    } catch (error) {
      await handleConflict(error, '撤回指令失败', scope);
    } finally {
      busy.value = false;
    }
  }

  async function interruptDirective(messageId?: string) {
    const targetId = messageId ?? pendingDirective.value?.messageId;
    const scope = currentScope();
    if (!targetId || busy.value) return;
    busy.value = true;
    try {
      if (editingMessageId.value === targetId || activeHold?.messageId === targetId) {
        editGeneration += 1;
        activeHold = null;
        exitEditLocal();
      }
      await handlers.interrupt(targetId, scope);
      await handlers.onSettled?.(scope);
    } catch (error) {
      await handleConflict(error, '插队执行失败', scope);
    } finally {
      busy.value = false;
    }
  }

  // 切换团队或排队指令变化时，按原作用域释放旧 Edit Hold 并清理编辑框。
  watch(
    [() => currentScope(), () => pendingDirective.value?.messageId ?? null],
    ([nextScope, nextId]) => {
      if (activeHold && (activeHold.scope !== nextScope || activeHold.messageId !== nextId)) {
        editGeneration += 1;
        releaseActiveHoldSilently();
        exitEditLocal();
        return;
      }
      if (editingMessageId.value && nextId !== editingMessageId.value) {
        editGeneration += 1;
        exitEditLocal();
      }
    },
  );

  onBeforeUnmount(() => {
    editGeneration += 1;
    releaseActiveHoldSilently();
    exitEditLocal();
  });

  return {
    editingMessageId,
    editDraft,
    busy,
    startEdit,
    cancelEdit,
    saveEdit,
    withdrawDirective,
    interruptDirective,
  };
}
