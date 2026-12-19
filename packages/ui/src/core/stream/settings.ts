import { STREAM_MBPS_MAX, STREAM_MBPS_MIN, type StreamBitrate, type StreamOptions } from '../hosts-store';

// 高性能模式的码率、帧率怎么算、怎么写（docs/specs/high-performance-v2.md「界面」，设计稿 8.5、8.6）。
// 几档码率写的都是上限，实际随网络自动调整。

/** 「自动」的码率上限（Mbps），同桌面端 stream/airhand.rs 的 DEFAULT_BITRATE_KBPS */
export const STREAM_AUTO_MBPS = 30;
/** 「流畅」「高清」的码率上限（Mbps） */
export const STREAM_SMOOTH_MBPS = 15;
export const STREAM_HIGH_MBPS = 80;

/** 连接时交给后端的码率上限（kbps）；null 表示「自动」（后端用 STREAM_AUTO_MBPS，定下的值在 StreamSession.bitrateKbps） */
export function streamBitrateKbps(s: Pick<StreamOptions, 'bitrate' | 'bitrateMbps'>): number | null {
  switch (s.bitrate) {
    case 'smooth':
      return STREAM_SMOOTH_MBPS * 1000;
    case 'high':
      return STREAM_HIGH_MBPS * 1000;
    case 'custom':
      return clampMbps(s.bitrateMbps) * 1000;
    default:
      return null;
  }
}

export function clampMbps(v: number): number {
  return Math.min(STREAM_MBPS_MAX, Math.max(STREAM_MBPS_MIN, Math.round(Number.isFinite(v) ? v : STREAM_MBPS_MIN)));
}

/** 本机显示器的刷新率取整；量不到（0、负数、不是数）时按 60 */
export function displayFps(refreshRate: number | null | undefined): number {
  return typeof refreshRate === 'number' && Number.isFinite(refreshRate) && refreshRate >= 1 ? Math.round(refreshRate) : 60;
}

/** 这次连接要的帧率：跟随本机显示器（窗口所在那块屏幕），或自定义的值。自定义的最高 120（STREAM_FPS_MAX） */
export function streamFps(s: Pick<StreamOptions, 'fps' | 'customFps'>, refreshRate: number | null | undefined): number {
  return s.fps === 'custom' ? s.customFps : displayFps(refreshRate);
}

/** 「画面」菜单里画质的几项（设计稿 8.6）：自动、流畅、高清写上限；自定义的选中时写出码率 */
export function bitrateChoices(s: Pick<StreamOptions, 'bitrate' | 'bitrateMbps'>): { id: StreamBitrate; label: string; desc: string | null }[] {
  return [
    { id: 'default', label: '自动', desc: `最高 ${STREAM_AUTO_MBPS} Mbps，随网络情况调整` },
    { id: 'smooth', label: '流畅', desc: `最高 ${STREAM_SMOOTH_MBPS} Mbps，适合较慢的网络` },
    { id: 'high', label: '高清', desc: `最高 ${STREAM_HIGH_MBPS} Mbps，适合有线网络` },
    { id: 'custom', label: s.bitrate === 'custom' ? `自定义码率（${clampMbps(s.bitrateMbps)} Mbps）…` : '自定义码率…', desc: null },
  ];
}

/** 连接设置里画质下拉框的写法（设计稿 8.5）：「自动」「流畅（最高 15 Mbps）」 */
export function bitrateLabel(bitrate: StreamBitrate): string {
  switch (bitrate) {
    case 'smooth':
      return `流畅（最高 ${STREAM_SMOOTH_MBPS} Mbps）`;
    case 'high':
      return `高清（最高 ${STREAM_HIGH_MBPS} Mbps）`;
    case 'custom':
      return '自定义';
    default:
      return '自动';
  }
}

/** 帧率的写法：「跟随本机显示器（120 帧/秒）」「自定义（240 帧/秒）」；量不到本机刷新率时不写数字 */
export function fpsLabel(s: Pick<StreamOptions, 'fps' | 'customFps'>, refreshRate: number | null): string {
  if (s.fps === 'custom') return `自定义（${s.customFps} 帧/秒）`;
  return refreshRate ? `跟随本机显示器（${displayFps(refreshRate)} 帧/秒）` : '跟随本机显示器';
}
