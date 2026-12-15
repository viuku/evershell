import type { RdpExit } from '../../types';

// 远程桌面断网自动重连（docs/specs/remote-desktop.md「借鉴 RustDesk 加的四样」）：
// 只对网络类的断开重连，间隔 1、2、4、8 秒，之后每 8 秒一次，从断开算起最多 5 分钟。
// 倒计时和重连由 core/rdp/controller.ts 做，这里只放规则和要显示的文字。

/** 从断开算起，过了这么久就不再重连 */
export const RECONNECT_LIMIT_MS = 5 * 60 * 1000;

const DELAYS = [1000, 2000, 4000, 8000];

/**
 * 第 attempt 次重连（从 1 起）前等多久，毫秒；elapsedMs 是从断开到现在过了多久，满 5 分钟返回 null（不再重连）。
 * attempt 不合法时按第 1 次算
 */
export function retryDelay(attempt: number, elapsedMs: number): number | null {
  if (elapsedMs >= RECONNECT_LIMIT_MS) return null;
  const i = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) - 1 : 0;
  return DELAYS[Math.min(i, DELAYS.length - 1)] ?? 8000;
}

/** 只有网络类的断开（连接被重置、超时、读写出错）自动重连；密码不对、被挤下线、协议错误、本机关闭都不重连 */
export function shouldRetry(exit: RdpExit): boolean {
  return exit.kind === 'network';
}

/** 倒计时还剩几秒：向上取整，不小于 0 */
export function secondsLeft(at: number, now: number): number {
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/** 等待重连时状态栏的文字 */
export const RECONNECT_WAITING_TEXT = '正在等待重新连接…';

/** 等待重连时画面中间的两行字：「连接已断开，将在 n 秒后重新连接」「网络中断（第 k 次重试）」 */
export function reconnectText(r: { attempt: number; at: number }, now: number): { title: string; detail: string } {
  return { title: `连接已断开，将在 ${secondsLeft(r.at, now)} 秒后重新连接`, detail: `网络中断（第 ${r.attempt} 次重试）` };
}
