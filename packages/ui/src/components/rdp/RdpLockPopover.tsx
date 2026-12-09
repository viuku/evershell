import { useEffect, useRef, useState } from 'react';
import { LockIcon } from '../common/Icons';
import { writeLocalClipboard } from './local-clipboard';
import { rdpSecurityLine } from './rdp-text';

/** 指针停在锁上多久打开、离开多久关上（单击打开的不会因为指针离开而关） */
const HOVER_OPEN_MS = 300;
const HOVER_CLOSE_MS = 300;

interface Props {
  fingerprint: string;
  tlsVersion: string | null;
  nla: boolean;
}

/**
 * 状态条最左边的锁（借鉴 RustDesk，设计稿第 6 块④）：单击或将指针悬停在上面，显示连接已加密、TLS 版本、
 * 是否用了网络级别身份验证、证书指纹，可以复制指纹和 Windows 那边核对。Esc、单击别处关上
 */
export function RdpLockPopover({ fingerprint, tlsVersion, nla }: Props) {
  /** hover：悬停打开的（指针离开就关）；click：单击打开的 */
  const [open, setOpen] = useState<'hover' | 'click' | null>(null);
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clearTimer, []);

  // 单击别处、按 Esc 关上
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = () => {
    writeLocalClipboard(fingerprint).then(
      () => setCopied('ok'),
      () => setCopied('fail'),
    );
  };

  return (
    <span
      ref={wrapRef}
      className="rdp-lock"
      onPointerEnter={() => {
        clearTimer();
        if (!open) timer.current = setTimeout(() => setOpen((o) => o ?? 'hover'), HOVER_OPEN_MS);
      }}
      onPointerLeave={() => {
        clearTimer();
        if (open === 'hover') timer.current = setTimeout(() => setOpen((o) => (o === 'hover' ? null : o)), HOVER_CLOSE_MS);
      }}
    >
      <button
        type="button"
        className="rdp-lock__btn"
        aria-label="连接安全信息"
        aria-expanded={!!open}
        aria-haspopup="dialog"
        onClick={() => {
          clearTimer();
          setOpen((o) => (o === 'click' ? null : 'click'));
        }}
      >
        <LockIcon size={11} />
      </button>
      {open && (
        <div className="rdp-lock__pop" role="dialog" aria-label="连接安全信息">
          <div className="rdp-lock__title">连接已加密</div>
          <div className="muted">{rdpSecurityLine(tlsVersion, nla)}</div>
          <div className="rdp-lock__label muted">证书指纹</div>
          <div className="rdp-lock__fp mono">{fingerprint}</div>
          <div className="rdp-lock__actions">
            <button type="button" className="btn" onClick={copy}>
              {copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败' : '复制指纹'}
            </button>
          </div>
        </div>
      )}
    </span>
  );
}
