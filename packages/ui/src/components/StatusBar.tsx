import type { MonitorStore, SessionInfo, SessionStatus } from '../core/session-manager';
import { useMaybeStore, type Store } from '../core/store';
import { AiBadge } from './ai/AiBadge';
import { LegacyAlgorithmsBadge } from './LegacyAlgorithmsBadge';
import { RdpLockPopover } from './rdp/RdpLockPopover';
import { rdpFooter } from './rdp/rdp-text';
import { rdpRatesText, type RdpRates } from '../core/rdp/stats';
import type { StreamController } from '../core/stream/controller';
import { streamFooter } from './stream/stream-text';

const STATUS_TEXT: Record<SessionStatus, string> = {
  connecting: '正在连接…',
  connected: '已连接',
  closed: '连接已断开',
  error: '连接失败',
};

/**
 * 底部状态条：AI 使用中（AI 标签页）、连接信息（用了旧加密算法时后面标黄）、编码、终端尺寸、延迟。
 * onStopAi：平台支持 AI 接入时传入；单击「停止」直接收回 AI 的使用权，连接不断，不再确认。
 * onEditConnection：打开这台服务器的连接设置（「高级」页），旧算法说明框里的「连接设置…」用；快速连接、打不开时不给
 */
export function StatusBar({
  session,
  monitor,
  rates = null,
  stream = null,
  onStopAi,
  onEditConnection,
}: {
  session: SessionInfo | null;
  monitor: MonitorStore | null;
  /** 远程桌面标签的性能信息（RdpController.rates） */
  rates?: Store<RdpRates | null> | null;
  /** 远程桌面标签的高性能模式（manager.stream）；高性能模式下状态条换成串流的 */
  stream?: StreamController | null;
  onStopAi?: (sessionId: string) => void;
  onEditConnection?: (() => void) | null;
}) {
  const state = useMaybeStore(monitor);
  const latency = session?.status === 'connected' ? state?.snapshot?.latencyMs : undefined;

  if (!session) {
    return (
      <footer className="footer">
        <span className="footer__status">
          <span className="footer__dot" />
          <span className="muted">未连接</span>
        </span>
      </footer>
    );
  }

  if (session.kind === 'rdp') return <RdpStatus session={session} rates={rates} stream={stream} />;

  const where = `${session.user}@${session.host}${session.port === 22 ? '' : `:${session.port}`}`;
  // 用户取消的连接（主机密钥、密码框点了取消）写“未连接”，不是“连接已断开”；圆点照样是断开的红色
  const label = session.cancelled ? '未连接' : STATUS_TEXT[session.status];
  const dot = `footer__dot footer__dot--${session.status}`;
  const detail =
    (session.status === 'error' || session.status === 'closed') && session.error
      ? session.error
      : session.status === 'closed' && session.exitCode !== null
        ? `退出码 ${session.exitCode}`
        : null;

  return (
    <footer className="footer">
      {session.ai && onStopAi && (
        <span className="ai-footer">
          <AiBadge />
          AI 使用中
          <button type="button" className="ai-linkbtn" data-tip="停止 AI 使用该会话" onClick={() => onStopAi(session.id)}>
            停止
          </button>
        </span>
      )}
      <span className="footer__status">
        <span className={dot} />
        {label} · {where}
        {session.status === 'connected' && session.legacy.length > 0 && (
          <LegacyAlgorithmsBadge
            key={session.id}
            legacy={session.legacy}
            onOpenSettings={session.serverId ? (onEditConnection ?? null) : null}
          />
        )}
        {detail && <span className="muted ellipsis footer__detail" title={detail}>{` · ${detail}`}</span>}
      </span>
      <span>{session.encoding}</span>
      <span>
        {session.termType} · {session.cols}×{session.rows}
      </span>
      <span className="footer__right" title={session.fingerprint ? `服务器指纹 ${session.fingerprint}` : undefined}>
        {latency != null ? `延迟 ${Math.round(latency)} ms` : ''}
      </span>
    </footer>
  );
}

/**
 * 远程桌面标签的状态条（设计稿「状态栏」）：锁 · 圆点 · 已连接 · 用户名@主机 · 分辨率 · 剪贴板已共享，右边是帧率、网速、延迟。
 * 单击锁或将指针悬停在锁上显示连接安全信息；自动重连等待时只写「正在等待重新连接…」
 */
function RdpStatus({ session, rates, stream }: { session: SessionInfo; rates: Store<RdpRates | null> | null; stream: StreamController | null }) {
  const r = useMaybeStore(rates);
  const st = useMaybeStore(stream?.state ?? null);
  const sr = useMaybeStore(stream?.rates ?? null);
  if (st?.mode === 'performance') {
    // 高性能模式：「已连接 · 高性能 · 主机 · 宽 × 高」，右边是「帧率 · 速度 · 延迟」
    const f = streamFooter(session, st);
    const failed = (session.status === 'error' || session.status === 'closed') && session.error;
    return (
      <footer className="footer">
        <span className="footer__status">
          <span className={`footer__dot footer__dot--${f.dot}`} />
          {f.parts.join(' · ')}
          {failed && <span className="muted ellipsis footer__detail" data-tip={session.error ?? undefined}>{` · ${session.error}`}</span>}
        </span>
        <span className="footer__right stream-footer__right">
          {sr && <span data-tip="仅统计实际显示到屏幕上的帧">{rdpRatesText(sr)}</span>}
        </span>
      </footer>
    );
  }
  const f = rdpFooter(session);
  const rdp = session.rdp;
  return (
    <footer className="footer">
      <span className="footer__status">
        {f.secure && rdp?.fingerprint && <RdpLockPopover fingerprint={rdp.fingerprint} tlsVersion={rdp.tlsVersion} nla={rdp.nla} />}
        <span className={`footer__dot footer__dot--${f.dot}`} />
        {f.parts.join(' · ')}
        {f.detail && <span className="muted ellipsis footer__detail" data-tip={f.detail}>{` · ${f.detail}`}</span>}
      </span>
      {r && (
        <span className="footer__right" data-tip={`画面静止时不传输，帧率为 0${r.video ? '；画面以 H.264 传输' : ''}`}>
          {rdpRatesText(r)}
        </span>
      )}
    </footer>
  );
}
