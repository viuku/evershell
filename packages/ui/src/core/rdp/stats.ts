import type { RdpStats } from '../../types';
import { formatRateLong } from '../format';

// 远程桌面的性能信息（docs/specs/remote-desktop.md「画面」）：后端只报累计数，这里每秒取一次、算成每秒多少。
// 显示在状态栏右边。

/** 多久取一次 */
export const RDP_STATS_INTERVAL_MS = 1000;

/** 算好的性能信息 */
export interface RdpRates {
  /** 每秒画出多少帧。画面静止时 Windows 不发，就是 0 */
  fps: number;
  /** 每秒收到多少字节 */
  down: number;
  /** 网络往返时间（毫秒）；平台量不到时为 null */
  latencyMs: number | null;
  /** 这次连接里 Windows 用视频方式（H.264）发过画面 */
  video: boolean;
}

export interface RdpSample extends RdpStats {
  /** 取的时刻（毫秒） */
  at: number;
}

/** 两次取的累计数之间的速率。时间没往前走、累计数变小（换了会话）时算不出来，返回 null */
export function rdpRates(prev: RdpSample, next: RdpSample): RdpRates | null {
  const secs = (next.at - prev.at) / 1000;
  if (!(secs > 0) || next.frames < prev.frames || next.bytes < prev.bytes) return null;
  return {
    fps: Math.round((next.frames - prev.frames) / secs),
    down: (next.bytes - prev.bytes) / secs,
    latencyMs: next.latencyMs,
    video: next.videoFrames > 0,
  };
}

/** 状态栏右边那一段：「28 帧/秒 · ↓ 3.2 MB/s · 延迟 32 ms」 */
export function rdpRatesText(r: RdpRates): string {
  const parts = [`${r.fps} 帧/秒`, `↓ ${formatRateLong(r.down)}`];
  if (r.latencyMs !== null) parts.push(`延迟 ${Math.round(r.latencyMs)} ms`);
  return parts.join(' · ');
}
