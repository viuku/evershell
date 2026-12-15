import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionInfo, TabPair } from '../core/session-manager';
import { clampPaneRatio } from '../core/split-view';

interface Props {
  pair: TabPair;
  /** 当前标签（两块里的一个） */
  activeId: string;
  left: SessionInfo;
  right: SessionInfo;
  /** 拖分隔线、键盘调整、双击平分 */
  onRatio(ratio: number): void;
  /** 在某一块里按下鼠标：它成为当前标签 */
  onActivate(tabId: string): void;
  /** 一块的内容（终端、命令栏、底栏） */
  renderPane(session: SessionInfo, active: boolean): ReactNode;
}

/** 键盘调整宽度时每按一下挪多少 */
const KEY_STEP = 0.02;

/**
 * 终端分屏：两个标签左右并排（docs/specs/split-view.md）。每块是完整的会话界面，中间一条能拖的分隔线，
 * 双击恢复平分，每块最少 300 像素（core/split-view.ts 的 clampPaneRatio）。当前那块顶上一条蓝线
 */
export function SplitView({ pair, activeId, left, right, onRatio, onActivate, renderPane }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const ratio = clampPaneRatio(width, pair.ratio);
  const setFromPointer = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    onRatio(clampPaneRatio(box.width, (clientX - box.left) / box.width));
  };

  const pane = (s: SessionInfo, grow: number) => {
    const on = s.id === activeId;
    return (
      <div
        key={s.id}
        className={`split__pane${on ? ' split__pane--on' : ''}`}
        style={{ flex: `${grow} 1 0` }}
        data-pane={s.id}
        onPointerDownCapture={() => {
          if (!on) onActivate(s.id);
        }}
      >
        {renderPane(s, on)}
      </div>
    );
  };

  return (
    <div ref={ref} className={`split${dragging ? ' split--dragging' : ''}`}>
      {pane(left, ratio)}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整左右宽度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        tabIndex={0}
        className={`split__divider${dragging ? ' split__divider--on' : ''}`}
        title="拖动调整宽度，双击恢复平分"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => {
          if (dragging) setFromPointer(e.clientX);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onLostPointerCapture={() => setDragging(false)}
        onDoubleClick={() => onRatio(0.5)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          onRatio(clampPaneRatio(width, ratio + (e.key === 'ArrowLeft' ? -KEY_STEP : KEY_STEP)));
        }}
      />
      {pane(right, 1 - ratio)}
    </div>
  );
}
