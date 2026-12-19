import type { SessionInfo } from '../../core/session-manager';
import type { StreamTabState } from '../../core/stream/controller';
import type { EnrollState } from '../../core/stream/enroll';

// 高性能模式画面中间的卡片、状态条要显示的文字（设计稿第 8 节）。按状态算出来，组件只管摆。
// 进度卡、说明框的文字在 enroll-text.ts。

export const MODE_OPTIONS = [
  { id: 'standard' as const, label: '标准' },
  { id: 'performance' as const, label: '高性能' },
];

export type StreamOverlay =
  | { kind: 'none' }
  /** 正在连接、正在等待画面（设计稿 8.4a） */
  | { kind: 'connecting'; title: string; detail: string }
  /** 连接中断、正在重新连接。message 是后端报的原因，另起一行显示 */
  | { kind: 'recovering'; title: string; detail: string; message: string | null }
  /**
   * 断开、失败：「重新连接」或「重试」、「使用标准模式」。失败（设计稿 8.4b、8.4c）的标题前有警告图标（caution），
   * 第二段灰字是 note，主按钮按原因：reverify「重新验证」、update「更新」、retry「重试」
   */
  | { kind: 'ended'; title: string; detail: string | null; failed: boolean; caution?: true; note?: string; primary?: 'reverify' | 'update' | 'retry' };

/** 会话切换不会让高性能组件重启，没有「约 30 秒」这回事 */
export const RECOVER_TITLE = '连接已中断，正在重新连接…';
export const RECOVER_DETAIL = '最多等待 90 秒。';

/** 授权已失效（设计稿 8.4c）、对方身份变了（稿子没画，照 8.4c 写）的第二段 */
const REVERIFY_NOTE = {
  revoked: '重新验证将使用该连接保存的 Windows 账户。',
  hostChanged: '确认无误后，重新验证将使用该连接保存的 Windows 账户。',
} as const;

/**
 * 画面中间显示什么。enroll 是登记流程的状态：验证通过、正在切换时进度卡在右下角（设计稿 8.1b ③），中间不再显示「正在连接」
 */
export function streamOverlay(s: StreamTabState, name: string, enroll: EnrollState['kind'] = 'idle'): StreamOverlay {
  switch (s.phase) {
    case 'live':
      return { kind: 'none' };
    case 'connecting':
      if (enroll === 'switching') return { kind: 'none' };
      // 已连上高性能组件、在等第一帧（设计稿 8.4a）
      if (s.waiting === 'firstFrame') return { kind: 'connecting', title: '正在等待画面…', detail: `已连接「${name}」· 高性能模式` };
      return { kind: 'connecting', title: `正在连接「${name}」…`, detail: '高性能模式' };
    case 'recovering':
      return { kind: 'recovering', title: RECOVER_TITLE, detail: RECOVER_DETAIL, message: s.recoverMessage };
    case 'failed': {
      // 正在重新验证、更新（进度卡在右下角）：中间不再留失败的卡片
      if (enroll === 'probing' || enroll === 'enrolling' || enroll === 'switching' || enroll === 'installing') return { kind: 'none' };
      const title = s.failure?.title ?? '无法进入高性能模式';
      const detail = s.failure?.message ?? null;
      const reason = s.failure?.reason;
      if (reason === 'revoked' || reason === 'hostChanged') return { kind: 'ended', title, detail, failed: true, caution: true, note: REVERIFY_NOTE[reason], primary: 'reverify' };
      if (reason === 'mismatch') return { kind: 'ended', title, detail, failed: true, caution: true, primary: 'update' };
      return { kind: 'ended', title, detail, failed: true, caution: true, primary: 'retry' };
    }
    case 'ended':
      return { kind: 'ended', title: '连接已断开', detail: null, failed: false };
  }
}

const STATUS = {
  connecting: '正在连接…',
  connected: '已连接',
  closed: '连接已断开',
  error: '连接失败',
} as const;

/** 高性能模式的状态条左边：「已连接 · 高性能 · 192.168.1.20 · 2560 × 1440」；恢复时只写「连接已中断，正在重新连接…」 */
export function streamFooter(session: Pick<SessionInfo, 'status' | 'host'>, s: StreamTabState): { dot: SessionInfo['status']; parts: string[] } {
  if (s.phase === 'recovering') return { dot: 'connecting', parts: [RECOVER_TITLE] };
  const parts: string[] = [STATUS[session.status], '高性能', session.host];
  if (session.status === 'connected' && s.width > 0 && s.height > 0) parts.push(`${s.width} × ${s.height}`);
  return { dot: session.status, parts };
}
