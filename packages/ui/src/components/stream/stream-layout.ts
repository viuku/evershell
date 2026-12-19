import type { StreamDisplayMode } from '../../core/stream/controller';
import type { StreamViewRect } from '../../types';
import type { Size } from '../rdp/layout';

// 高性能模式的视频摆在哪（设计稿 Use1）。视频由后端画在网页下面的原生图层上，网页只能告诉它一块矩形，裁不了，
// 所以「原始大小」放不下时也按比例缩小，免得画到画面区域外面去。

/** 视频相对画面区域左上角的位置和大小（CSS 像素），对齐到物理像素 */
export function streamLayout(mode: StreamDisplayMode, remote: Size, area: Size, dpr: number): { left: number; top: number; width: number; height: number } {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  if (!(remote.width > 0 && remote.height > 0 && area.width > 0 && area.height > 0)) {
    // 还不知道远程画面多大：先占满整块，连上后再按比例摆
    return { left: 0, top: 0, width: Math.max(0, area.width), height: Math.max(0, area.height) };
  }
  const fit = Math.min((area.width * ratio) / remote.width, (area.height * ratio) / remote.height);
  const scale = mode === 'original' ? Math.min(1, fit) : fit;
  const snap = (v: number) => Math.round(v * ratio) / ratio;
  const width = snap((remote.width * scale) / ratio);
  const height = snap((remote.height * scale) / ratio);
  return { left: snap((area.width - width) / 2), top: snap((area.height - height) / 2), width, height };
}

/**
 * 本机画的远程指针：指针图像的一个像素在本机占几个 CSS 像素。
 * 视频按 layoutWidth / remoteWidth 缩放，视频的一个像素又对应指针图像的 scale 个像素（视频比远程显示器小时小于 1）。
 * 还不知道大小时按 1
 */
export function streamCursorFactor(layoutWidth: number, remoteWidth: number, scale: number): number {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (!(layoutWidth > 0 && remoteWidth > 0)) return s;
  return (layoutWidth / remoteWidth) * s;
}

/** 加上画面区域在网页里的位置，就是交给后端的矩形 */
export function pageRect(areaLeft: number, areaTop: number, layout: { left: number; top: number; width: number; height: number }, visible: boolean): StreamViewRect {
  return { x: areaLeft + layout.left, y: areaTop + layout.top, width: layout.width, height: layout.height, visible };
}

/** 两个矩形一样（不重复报给后端） */
export function sameRect(a: StreamViewRect | null, b: StreamViewRect): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.visible === b.visible;
}

/** 视频显示时，从视频占位往上的每一层都要透明，加这个类名；不影响其他标签（只加在这一串祖先上） */
export const SEE_THROUGH_CLASS = 'stream-see-through';

/**
 * 给 el 往上的祖先（含 html）加上透明的类名，返回撤销函数。
 * 类名是直接加在元素上的，祖先重新渲染、换了 className（例如进出全屏）会把它冲掉，底色就盖住了下面的画面
 * （2026-12-18 所有者碰到：全屏后一片白，退出也不恢复）。所以一直盯着这些祖先，被冲掉就补回去
 */
export function seeThrough(el: HTMLElement): () => void {
  const marked: Element[] = [];
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (!cur.classList.contains(SEE_THROUGH_CLASS)) {
      cur.classList.add(SEE_THROUGH_CLASS);
      marked.push(cur);
    }
  }
  const restore = () => {
    for (const m of marked) if (!m.classList.contains(SEE_THROUGH_CLASS)) m.classList.add(SEE_THROUGH_CLASS);
  };
  const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(restore);
  for (const m of marked) observer?.observe(m, { attributes: true, attributeFilter: ['class'] });
  return () => {
    observer?.disconnect();
    for (const m of marked) m.classList.remove(SEE_THROUGH_CLASS);
  };
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 右下角的进度卡拖动后的偏移：整张卡片留在画面区域里。
 * base 是卡片没挪动时的位置，bounds 是画面区域，都用同一个坐标系
 */
export function clampCardOffset(want: { x: number; y: number }, base: Box, bounds: Box): { x: number; y: number } {
  const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, Math.min(min, max)), Math.max(min, max));
  return {
    x: clamp(want.x, bounds.left - base.left, bounds.right - base.right),
    y: clamp(want.y, bounds.top - base.top, bounds.bottom - base.bottom),
  };
}
