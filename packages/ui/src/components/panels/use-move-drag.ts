import { useEffect, useRef, useState, type RefObject } from 'react';

/** 按下后移动超过这么多像素才算拖动，手抖一下仍是单击 */
const THRESHOLD = 4;

/** 拖到了哪里：文件表里的某个文件夹行，或者左边目录树上的某个文件夹 */
export interface MoveTarget {
  path: string;
  where: 'row' | 'tree';
}

export interface MoveDragState {
  /** 指针旁显示的文字（「名称 等 N 项」） */
  label: string;
  x: number;
  y: number;
  /** 指针下面能放的文件夹；不能放的（原来的文件夹、被拖的文件夹自己和它里面）为 null */
  target: MoveTarget | null;
}

export interface MoveDragStart {
  label: string;
  /** 这个文件夹能不能放 */
  canDrop(path: string): boolean;
  onDrop(path: string): void;
  /** 按下后没拖动就松开：照单击处理（比如只选中这一行） */
  onClick(): void;
}

type Start = (e: { clientX: number; clientY: number }, opts: MoveDragStart) => void;

/** 指针下面带 data-move-target（文件夹路径）的元素；data-move-where 写它是文件表的行还是目录树上的 */
function targetAt(x: number, y: number): MoveTarget | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-move-target]');
  const path = el?.dataset.moveTarget;
  if (!el || path === undefined) return null;
  return { path, where: el.dataset.moveWhere === 'tree' ? 'tree' : 'row' };
}

/**
 * 在已选中的行上按住拖动：把选中的项目拖到文件夹上移动（设计稿方案 A）。在没选中的行上按住拖动仍是连选
 * （use-drag-select.ts），由调用方在按下时分开。用鼠标事件自己做，不用网页的拖放（那一套已经用来接从访达拖进来的文件）：
 * 指针下面的文件夹由 data-move-target 认，拖动中按 Esc、窗口失去焦点就取消。
 */
export function useMoveDrag(): { drag: MoveDragState | null; start: Start; ghostRef: RefObject<HTMLDivElement | null> } {
  const [drag, setDrag] = useState<MoveDragState | null>(null);
  const stopRef = useRef<() => void>(() => {});
  /** 跟着指针的那个标签：指针动了直接挪它，指针下的文件夹变了才重画整个文件区（列表长时每动一下都重画会卡） */
  const ghostRef = useRef<HTMLDivElement | null>(null);

  const start: Start = (e, opts) => {
    stopRef.current();
    const x0 = e.clientX;
    const y0 = e.clientY;
    let active = false;
    let target: MoveTarget | null = null;

    const update = (x: number, y: number, first: boolean) => {
      const hit = targetAt(x, y);
      const next = hit && opts.canDrop(hit.path) ? hit : null;
      const changed = next?.path !== target?.path || next?.where !== target?.where;
      target = next;
      if (first || changed || !ghostRef.current) setDrag({ label: opts.label, x, y, target });
      else placeGhost(ghostRef.current, x, y);
    };
    const onMove = (ev: MouseEvent) => {
      // 在窗口外面松开的鼠标收不到 mouseup，回来时按键已经放开了
      if ((ev.buttons & 1) === 0) return stop();
      if (!active && Math.hypot(ev.clientX - x0, ev.clientY - y0) < THRESHOLD) return;
      const first = !active;
      active = true;
      update(ev.clientX, ev.clientY, first);
    };
    const onUp = () => {
      const wasActive = active;
      const at = target;
      stop();
      if (!wasActive) opts.onClick();
      else if (at) opts.onDrop(at.path);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !active) return;
      // 只取消拖动，不让文件列表再拿这个 Esc 去取消剪切、取消选择
      ev.preventDefault();
      ev.stopPropagation();
      stop();
    };
    const stop = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', stop);
      stopRef.current = () => {};
      setDrag(null);
    };
    stopRef.current = stop;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', stop);
  };

  useEffect(() => () => stopRef.current(), []);
  return { drag, start, ghostRef };
}

/** 标签放在指针右下方一点，不挡住指针下面的文件夹 */
export function ghostPosition(x: number, y: number): { left: number; top: number } {
  return { left: x + 14, top: y + 12 };
}

function placeGhost(el: HTMLElement, x: number, y: number): void {
  const { left, top } = ghostPosition(x, y);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}
