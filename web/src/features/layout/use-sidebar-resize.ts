import { ref } from 'vue';
import { useUiStore } from '@/stores/ui';

/** 一级图标栏固定宽度（px），不参与宽度拖拽。 */
const PRIMARY_RAIL_WIDTH = 64;

/** 二级面板与右栏拖拽/键盘调整宽度 + 持久化；与页面布局解耦，便于单独测试。 */
export function useSidebarResize() {
  const ui = useUiStore();
  const resizing = ref(false);
  let drag:
    | { side: 'left' | 'right'; x: number; width: number }
    | undefined;

  function resizeWidth(side: 'left' | 'right', width: number) {
    const other =
      side === 'left'
        ? (ui.contextCollapsed ? 60 : ui.contextWidth) + PRIMARY_RAIL_WIDTH
        : PRIMARY_RAIL_WIDTH + (ui.sidebarCollapsed ? 0 : ui.sidebarWidth);
    const minCenter = side === 'left' ? 420 : 360;
    const max = Math.max(
      side === 'left' ? 180 : 280,
      window.innerWidth - other - minCenter,
    );
    if (side === 'left')
      ui.sidebarWidth = Math.round(Math.max(180, Math.min(400, max, width)));
    else ui.contextWidth = Math.round(Math.max(280, Math.min(1120, max, width)));
  }
  function beginResize(event: PointerEvent, side: 'left' | 'right') {
    if (event.button !== 0) return;
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    drag = {
      side,
      x: event.clientX,
      width: side === 'left' ? ui.sidebarWidth : ui.contextWidth,
    };
    resizing.value = true;
    event.preventDefault();
  }
  function moveResize(event: PointerEvent) {
    if (!drag) return;
    resizeWidth(
      drag.side,
      drag.width + (event.clientX - drag.x) * (drag.side === 'left' ? 1 : -1),
    );
  }
  function endResize() {
    if (!drag) return;
    drag = undefined;
    resizing.value = false;
    ui.persist();
  }
  function keyboardResize(event: KeyboardEvent, side: 'left' | 'right') {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    resizeWidth(
      side,
      (side === 'left' ? ui.sidebarWidth : ui.contextWidth) +
        direction * (side === 'left' ? 16 : -16),
    );
    ui.persist();
  }

  return {
    resizing,
    beginResize,
    moveResize,
    endResize,
    keyboardResize,
  };
}
