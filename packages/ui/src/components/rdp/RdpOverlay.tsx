import { useEffect, useState } from 'react';
import type { SessionInfo } from '../../core/session-manager';
import { BoltIcon, SpinnerIcon } from '../common/Icons';
import { rdpDimmed, rdpOverlay } from './rdp-text';

interface Props {
  session: SessionInfo;
  /** 断开、失败后的「重新连接」 */
  onReconnect(): void;
  /** 自动重连倒计时时的「取消」「立即重连」 */
  onCancelRetry(): void;
  onRetryNow(): void;
}

/** 倒计时时每 250 毫秒刷新一次「将在 N 秒后重新连接」 */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

/**
 * 画面中间的提示（设计稿第 4、6 块）：连接中、自动重连倒计时、断开。断开时画面停在最后一帧并变灰（RdpView 加样式），
 * 提示框之外的地方不挡鼠标。证书框、密码框是模态窗，不在这里（components/common/Dialogs.tsx）
 */
export function RdpOverlay({ session, onReconnect, onCancelRetry, onRetryNow }: Props) {
  const now = useNow(!!session.rdp?.reconnect && session.status === 'connecting');
  const o = rdpOverlay(session, now);
  if (o.kind === 'none') return null;
  // 后面是变灰的画面时放在卡片里，免得看不清；还没出过画面时直接写在底色上（设计稿「连接中」「断开」）。
  // 底色固定是黑的（styles/rdp.css），所以写在底色上的这种提示固定用深色配色，浅色界面里也看得清
  const card = o.kind === 'reconnect' || rdpDimmed(session);
  return (
    <div className="rdp-overlay">
      <div className={`rdp-overlay__card${card ? '' : ' rdp-overlay__card--bare ap-dark'}`} role="status" aria-live="polite">
        {o.kind === 'connecting' && (
          <>
            <div className="rdp-overlay__title">
              <SpinnerIcon size={14} />
              {o.title}
            </div>
            <div className="rdp-overlay__detail">{o.detail}</div>
          </>
        )}
        {o.kind === 'reconnect' && (
          <>
            <div className="rdp-overlay__title">{o.title}</div>
            <div className="rdp-overlay__detail">{o.detail}</div>
            <div className="rdp-overlay__actions">
              <button type="button" className="btn" onClick={onCancelRetry}>
                取消
              </button>
              <button type="button" className="btn btn-primary" onClick={onRetryNow}>
                立即重连
              </button>
            </div>
          </>
        )}
        {o.kind === 'ended' && (
          <>
            <div className="rdp-overlay__title">{o.title}</div>
            {o.detail && <div className="rdp-overlay__detail">{o.detail}</div>}
            <div className="rdp-overlay__actions">
              <button type="button" className="btn" onClick={onReconnect}>
                <BoltIcon size={12} />
                重新连接
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
