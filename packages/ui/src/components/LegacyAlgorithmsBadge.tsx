import { Fragment, useEffect, useRef, useState } from 'react';
import { legacyRows } from '../core/legacy-algorithms';
import type { LegacyAlgorithm } from '../types';

/**
 * 状态栏「已连接 · 用户@地址」后面的黄色小标签「旧算法」（docs/specs/legacy-algorithms.md，设计稿第 3 块方案 A）：
 * 这次连接用到了旧加密算法。单击弹出说明框，列出用到的算法；Esc、单击别处关上。
 * onOpenSettings：打开这台服务器的连接设置（「高级」页）；快速连接、打不开编辑框时不给，说明框里就没有「连接设置…」
 */
export function LegacyAlgorithmsBadge({ legacy, onOpenSettings }: { legacy: readonly LegacyAlgorithm[]; onOpenSettings: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  // 单击别处、按 Esc 关上；Esc 关上时焦点回到标签上
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const rows = legacyRows(legacy);
  return (
    <span ref={wrapRef} className="legacy-badge">
      <button
        ref={btnRef}
        type="button"
        className="legacy-badge__btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        旧算法
      </button>
      {open && (
        <div className="legacy-pop" role="dialog" aria-label="本次连接使用的旧加密算法">
          <div className="legacy-pop__title">本次连接使用的旧加密算法</div>
          <dl className="legacy-pop__list">
            {rows.map((r) => (
              <Fragment key={`${r.label}:${r.name}`}>
                <dt className="muted">{r.label}</dt>
                <dd className="mono">{r.name}</dd>
              </Fragment>
            ))}
          </dl>
          <div className="legacy-pop__foot">
            <span className="muted">如服务器已升级，可在连接设置中关闭</span>
            {onOpenSettings && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
              >
                连接设置…
              </button>
            )}
          </div>
        </div>
      )}
    </span>
  );
}
