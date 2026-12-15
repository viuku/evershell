import { useEffect, useRef, useState, type RefObject } from 'react';
import { copyDrop, copyZone, type CopyDrop } from '../../core/file-drag';
import type { FileDragPayload } from '../../types';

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
  /** 指针在另一块文件区上（并排时，docs/specs/split-view.md）：ok 能复制过去，no 不能；不在别的文件区上为 null */
  copy: 'ok' | 'no' | null;
}

export interface MoveDragStart {
  label: string;
  /** 这个文件夹能不能放 */
  canDrop(path: string): boolean;
  onDrop(path: string): void;
  /** 按下后没拖动就松开：照单击处理（比如只选中这一行） */
  onClick(): void;
  /**
   * 本文件区是哪个会话的（from），和拖到别的文件区时复制的来源（payload，平台不支持服务器之间复制时为 null）。
   * 给了才认得出别的文件区（[data-files-for]）：指针在别的文件区上时不再找本区的文件夹，改成复制到那一块
   */
  copy?: { from: string; payload(): FileDragPayload | null };
}

type Start = (e: { clientX: number; clientY: number }, opts: MoveDragStart) => void;

/**
 * 指针下面带 data-move-target（文件夹路径）的元素；data-move-where 写它是文件表的行还是目录树上的。
 * zone 给了时只认这块文件区（[data-files-for]）里的
 */
function targetAt(x: number, y: number, zone?: string): MoveTarget | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-move-target]');
  const path = el?.dataset.moveTarget;
  if (!el || path === undefined) return null;
  if (zone !== undefined && el.closest<HTMLElement>('[data-files-for]')?.dataset.filesFor !== zone) return null;
  return { path, where: el.dataset.moveWhere === 'tree' ? 'tree' : 'row' };
}

/** 指针在另一块文件区上：放到哪、能不能放。不在别的文件区上为 null */
function copyAt(x: number, y: number, from: string, payload: () => FileDragPayload | null): CopyDrop | null {
  const el = document.elementFromPoint(x, y);
  const zoneEl = el?.closest<HTMLElement>('[data-files-for]');
  const to = zoneEl?.dataset.filesFor;
  if (!el || !zoneEl || to === undefined || to === from) return null;
  const zone = copyZone(to);
  const hit = el.closest<HTMLElement>('[data-move-target]');
  const folder = hit && zoneEl.contains(hit) ? hit : null;
  const path = folder?.dataset.moveTarget ?? zone?.files.store.get().cwd ?? '/';
  const where = folder ? (folder.dataset.moveWhere === 'tree' ? 'tree' : 'row') : 'table';
  const data = zone ? payload() : null;
  return { to, path, where, ok: !!zone && !!data && zone.files.canCopyFrom(data, path) };
}

const sameDrop = (a: CopyDrop | null, b: CopyDrop | null) =>
  a === b || (!!a && !!b && a.to === b.to && a.path === b.path && a.where === b.where && a.ok === b.ok);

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
    /** 指针在另一块文件区上时放到哪（并排时复制过去） */
    let cross: CopyDrop | null = null;
    // 复制的来源只取一次（拖动开始时选中的项目）
    let payload: FileDragPayload | null | undefined;
    const getPayload = () => (payload === undefined ? (payload = opts.copy?.payload() ?? null) : payload);

    const update = (x: number, y: number, first: boolean) => {
      const nextCross = opts.copy ? copyAt(x, y, opts.copy.from, getPayload) : null;
      const hit = nextCross ? null : targetAt(x, y, opts.copy?.from);
      const next = hit && opts.canDrop(hit.path) ? hit : null;
      const changed = next?.path !== target?.path || next?.where !== target?.where || !sameDrop(nextCross, cross);
      target = next;
      if (!sameDrop(nextCross, cross)) copyDrop.set(nextCross);
      cross = nextCross;
      const copy = cross ? (cross.ok ? 'ok' : 'no') : null;
      if (first || changed || !ghostRef.current) setDrag({ label: opts.label, x, y, target, copy });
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
      const to = cross;
      stop();
      if (!wasActive) opts.onClick();
      else if (to?.ok) {
        // 放进另一块文件区：由那一块从这台服务器复制过去（同名先问，排进传输列表）
        const zone = copyZone(to.to);
        const data = getPayload();
        if (zone && data) void zone.files.copyFromSession(data, to.path, zone.ask);
      } else if (at) opts.onDrop(at.path);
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
      if (cross) copyDrop.set(null);
      cross = null;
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
