import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { CheckIcon, SpinnerIcon } from '../common/Icons';
import { clampCardOffset, type Box } from './stream-layout';

/**
 * 右下角的卡片（设计稿 8.1、8.2c）。按住卡片空白处或标题可以拖到画面区域里的别处（挡住了 Windows 里要看的东西时挪开），按钮照常能点。
 * 按下时不抢画面的焦点
 */
export function CornerCard({ title, children, label }: { title: string; children: ReactNode; label?: string }) {
  const ref = useRef<HTMLElement>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; from: { x: number; y: number }; base: Box; bounds: Box } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, input, select, textarea')) return;
    const el = ref.current;
    const parent = el?.offsetParent;
    if (!el || !parent) return;
    const r = el.getBoundingClientRect();
    const b = parent.getBoundingClientRect();
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      from: offset,
      base: { left: r.left - offset.x, top: r.top - offset.y, right: r.right - offset.x, bottom: r.bottom - offset.y },
      bounds: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (d) setOffset(clampCardOffset({ x: d.from.x + e.clientX - d.x, y: d.from.y + e.clientY - d.y }, d.base, d.bounds));
  };
  const end = () => {
    drag.current = null;
  };
  return (
    <section
      ref={ref}
      className="stream-corner stream-corner--wide"
      aria-label={label ?? title}
      aria-live="polite"
      style={offset.x || offset.y ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <h2 className="stream-corner__title">{title}</h2>
      {children}
    </section>
  );
}

export interface StepLineView {
  key: string;
  label: string;
  state: 'done' | 'now' | 'todo';
  hint: string | null;
  warn: boolean;
}

/** 卡片里的几步：做完的打勾，正在做的转圈，没做的灰点（设计稿 8.1b、8.2c） */
export function StepList({ steps }: { steps: StepLineView[] }) {
  return (
    <ol className="stream-steps">
      {steps.map((s) => (
        <li key={s.key} className={`stream-steps__item stream-steps__item--${s.state}`} aria-current={s.state === 'now' ? 'step' : undefined}>
          <span className="stream-steps__mark" aria-hidden="true">
            {s.state === 'done' ? <CheckIcon size={11} /> : s.state === 'now' ? <SpinnerIcon size={12} /> : <span className="stream-steps__dot" />}
          </span>
          <span>{s.label}</span>
          {s.hint && (
            <span className={`stream-steps__hint${s.warn ? ' stream-steps__hint--warn' : ''}`} role={s.warn ? 'alert' : undefined}>
              {s.hint}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
