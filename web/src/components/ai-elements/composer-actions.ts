type ComposerState = { draft: string; sending: boolean; disabled: boolean; queueLocked?: boolean; hasAttachments?: boolean };
export function createComposerActions(state: () => ComposerState, send: () => void) {
  function submit() {
    const current = state();
    // 正文和附件任一非空即可发送;附件-only 是合法消息。
    if ((current.draft.trim() || current.hasAttachments) && !current.sending && !current.disabled && !current.queueLocked) send();
  }
  function onKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (state().queueLocked && (event.key === 'Enter' || ((event.metaKey || event.ctrlKey) && event.key === 'Enter'))) {
      event.preventDefault();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    submit();
  }
  return { submit, onKeydown };
}
