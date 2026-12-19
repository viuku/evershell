import { RECONNECT_WAITING_TEXT, reconnectText } from '../../core/rdp/reconnect';
import type { RdpQuality } from '../../core/hosts-store';
import type { RdpDisplayMode } from '../../core/rdp/controller';
import type { SessionInfo, SessionStatus } from '../../core/session-manager';

// 远程桌面标签上要显示的文字：画面中间的提示（连接中、自动重连倒计时、断开）、底部状态条。
// 按 SessionInfo 算出来，组件只管摆（文案见施工计划「文案」表）。

/** 远程桌面的默认端口，状态条上不写 */
const RDP_PORT = 3389;

/** 用户名@主机，端口不是 3389 时带上 */
export function rdpWhere(s: Pick<SessionInfo, 'user' | 'host' | 'port'>): string {
  const host = s.port === RDP_PORT ? s.host : `${s.host}:${s.port}`;
  return s.user ? `${s.user}@${host}` : host;
}

export type RdpOverlay =
  | { kind: 'none' }
  /** 正在连接（含自动重连倒计时走完后的那次连接） */
  | { kind: 'connecting'; title: string; detail: string }
  /** 自动重连倒计时：「取消」「立即重连」 */
  | { kind: 'reconnect'; title: string; detail: string }
  /** 断开、连接失败、取消：「重新连接」 */
  | { kind: 'ended'; title: string; detail: string | null };

/** 画面中间显示什么；now 是现在的时间（倒计时用） */
export function rdpOverlay(s: SessionInfo, now: number): RdpOverlay {
  if (s.status === 'connected') return { kind: 'none' };
  if (s.status === 'connecting') {
    const r = s.rdp?.reconnect;
    if (r) return { kind: 'reconnect', ...reconnectText(r, now) };
    return { kind: 'connecting', title: `正在连接 ${s.name}…`, detail: s.port === RDP_PORT ? s.host : `${s.host}:${s.port}` };
  }
  // 用户自己取消的（密码框、证书框点了取消）写「未连接」，同状态条
  const title = s.cancelled ? '未连接' : s.status === 'error' ? '连接失败' : '连接已断开';
  return { kind: 'ended', title, detail: s.error };
}

/** 断开以后画面停在最后一帧并变灰；还没出过画面时不用灰 */
export function rdpDimmed(s: SessionInfo): boolean {
  return s.status !== 'connected' && (s.rdp?.width ?? 0) > 0;
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  connecting: '正在连接…',
  connected: '已连接',
  closed: '连接已断开',
  error: '连接失败',
};

export interface RdpFooter {
  /** 圆点的颜色，同 SSH */
  dot: SessionStatus;
  /** 「已连接 · 用户名@主机 · 1600 × 900 · 剪贴板已共享」这样用「 · 」连起来的几段 */
  parts: string[];
  /** 断开的原因，可能很长，单独一段（放不下时省略） */
  detail: string | null;
  /** 连着：状态条最左边显示锁 */
  secure: boolean;
}

/** 底部状态条（设计稿「状态栏」「正在等待重新连接…」） */
export function rdpFooter(s: SessionInfo): RdpFooter {
  const rdp = s.rdp;
  if (s.status === 'connecting' && rdp?.reconnect) {
    return { dot: 'connecting', parts: [RECONNECT_WAITING_TEXT], detail: null, secure: false };
  }
  const label = s.cancelled ? '未连接' : STATUS_TEXT[s.status];
  const parts = [label, rdpWhere(s)];
  if (s.status === 'connected' && rdp) {
    if (rdp.width > 0 && rdp.height > 0) parts.push(`${rdp.width} × ${rdp.height}`);
    if (rdp.clipboardShared) parts.push('剪贴板已共享');
  }
  const ended = s.status === 'closed' || s.status === 'error';
  return { dot: s.status, parts, detail: ended ? s.error : null, secure: s.status === 'connected' && !!rdp?.fingerprint };
}

/** 锁的浮层第二行：「TLS 1.3 · 网络级别身份验证」；没用网络级别身份验证时也写明 */
export function rdpSecurityLine(tlsVersion: string | null, nla: boolean): string {
  const tls = tlsVersion || 'TLS';
  return nla ? `${tls} · 网络级别身份验证` : `${tls} · 未使用网络级别身份验证`;
}

/** 「画面」菜单里的画质 */
export const QUALITIES: { quality: RdpQuality; label: string; desc: string }[] = [
  { quality: 'smooth', label: '流畅优先', desc: '以视频方式压缩画面，占用带宽较少' },
  { quality: 'quality', label: '画质优先', desc: '文字和颜色最清晰，占用带宽较多' },
];

/** 「画面」菜单里的显示方式 */
export const DISPLAY_MODES: { mode: RdpDisplayMode; label: string }[] = [
  { mode: 'fit', label: '缩放以适应窗口' },
  { mode: 'original', label: '原始大小' },
];

/** 工具栏「断开 / 重新连接」按钮的提示和能不能按 */
export function boltAction(status: SessionStatus): { label: string; action: 'disconnect' | 'reconnect' | null } {
  if (status === 'connected') return { label: '断开', action: 'disconnect' };
  if (status === 'connecting') return { label: '正在连接…', action: null };
  return { label: '重新连接', action: 'reconnect' };
}
