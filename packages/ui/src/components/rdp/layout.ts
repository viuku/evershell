import type { RdpDisplayMode } from '../../core/rdp/controller';

// 远程画面在标签里怎么摆（docs/specs/remote-desktop.md「画面」）。都是纯函数，RdpView 每次大小变了重算。
// 三种尺寸：远程画面的像素（remote）、画面区域的 CSS 像素（view）、屏幕的物理像素（CSS 像素 × devicePixelRatio）。

export interface Size {
  width: number;
  height: number;
}

export interface CanvasLayout {
  /** canvas 的 CSS 尺寸和相对画面区域左上角的位置（已对齐到物理像素） */
  width: number;
  height: number;
  left: number;
  top: number;
  /** 一个远程像素占几个物理像素：1 就是一比一 */
  scale: number;
  /** 画面比区域大，要滚动查看（只有原始大小会） */
  scroll: boolean;
  /** 一比一显示：关掉平滑插值，字最清楚；缩放时才平滑（借鉴 RustDesk） */
  pixelated: boolean;
}

/** 跟随窗口大小时，远程画面比区域小这么多物理像素以内算正好（控制器把宽取成偶数、去掉小数） */
const FOLLOW_SLACK = 2;

function validRatio(dpr: number): number {
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

/** 对齐到物理像素，不然一比一的画面落在半个像素上也会糊 */
function snap(v: number, dpr: number): number {
  return Math.round(v * dpr) / dpr;
}

/**
 * 画面的摆法：
 * - 原始大小：一个远程像素对一个物理像素，比区域小时居中，大时从左上角开始、可以滚动；
 * - 缩放以适应窗口：整幅按比例缩放到正好放下（放大、缩小都做），居中；
 * - 跟随窗口大小：远程分辨率本来就按区域的物理像素请求，对上了就一比一；改大小还没生效（或服务器不支持改）时按比例缩放
 */
export function canvasLayout(mode: RdpDisplayMode, remote: Size, view: Size, devicePixelRatio: number): CanvasLayout {
  const dpr = validRatio(devicePixelRatio);
  if (!(remote.width > 0 && remote.height > 0 && view.width > 0 && view.height > 0)) {
    return { width: 0, height: 0, left: 0, top: 0, scale: 1, scroll: false, pixelated: true };
  }
  const deviceW = view.width * dpr;
  const deviceH = view.height * dpr;
  const fit = Math.min(deviceW / remote.width, deviceH / remote.height);
  let scale: number;
  if (mode === 'original') scale = 1;
  else if (mode === 'fit') scale = fit;
  else {
    const exact =
      remote.width <= deviceW && remote.height <= deviceH && deviceW - remote.width <= FOLLOW_SLACK && deviceH - remote.height <= FOLLOW_SLACK;
    scale = exact ? 1 : fit;
  }
  const width = (remote.width * scale) / dpr;
  const height = (remote.height * scale) / dpr;
  const scroll = mode === 'original' && (width > view.width + 0.01 || height > view.height + 0.01);
  return {
    width,
    height,
    left: Math.max(0, snap((view.width - width) / 2, dpr)),
    top: Math.max(0, snap((view.height - height) / 2, dpr)),
    scale,
    scroll,
    pixelated: Math.abs(scale - 1) < 1e-9,
  };
}

/** 画面区域的物理像素（start、resize 要的大小），四舍五入 */
export function deviceSize(view: Size, devicePixelRatio: number): Size {
  const dpr = validRatio(devicePixelRatio);
  return { width: Math.max(0, Math.round(view.width * dpr)), height: Math.max(0, Math.round(view.height * dpr)) };
}

/** 指针在页面上的位置换成远程画面上的像素：rect 是 canvas 现在的位置（getBoundingClientRect），超出画面的限在边上 */
export function toRemotePoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  remote: Size,
): { x: number; y: number } {
  const axis = (client: number, start: number, cssLen: number, remoteLen: number) => {
    if (!(cssLen > 0) || !(remoteLen > 0)) return 0;
    const v = Math.floor(((client - start) * remoteLen) / cssLen);
    return Math.min(remoteLen - 1, Math.max(0, Number.isFinite(v) ? v : 0));
  };
  return { x: axis(clientX, rect.left, rect.width, remote.width), y: axis(clientY, rect.top, rect.height, remote.height) };
}

/** 浏览器自定义光标最大 128 × 128（CSS 像素），再大就不显示 */
export const CURSOR_MAX = 128;

/**
 * 远程指针画成 CSS 光标时的大小和热点（CSS 像素）。光标跟着画面一起缩放：factor 是一个远程像素占几个 CSS 像素
 * （CanvasLayout.scale ÷ devicePixelRatio），一比一显示时和 Windows 里一样大。缩放后太大、太小时返回 null，退回本机的箭头
 */
export function cursorBox(
  pointer: { w: number; h: number; hotX: number; hotY: number },
  factor: number,
): { w: number; h: number; hotX: number; hotY: number } | null {
  const f = Number.isFinite(factor) && factor > 0 ? factor : 1;
  if (!(pointer.w > 0 && pointer.h > 0)) return null;
  const w = Math.max(1, Math.round(pointer.w * f));
  const h = Math.max(1, Math.round(pointer.h * f));
  if (w > CURSOR_MAX || h > CURSOR_MAX) return null;
  const hotX = Math.min(w - 1, Math.max(0, Math.round(pointer.hotX * f)));
  const hotY = Math.min(h - 1, Math.max(0, Math.round(pointer.hotY * f)));
  return { w, h, hotX, hotY };
}
