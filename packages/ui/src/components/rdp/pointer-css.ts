import type { RdpPointer, StreamPointer } from '../../types';
import { cursorBox } from './layout';

// 远程指针换成本机的 CSS 光标：远程桌面（RdpView）和高性能模式（StreamView）共用。
// 指针图像按画面的缩放一起缩放（高分屏、画面缩小时指针跟着变），超过浏览器能用的大小时退回默认箭头。

/** 远程指针画成 PNG 的 data URL，缩放到 box 的大小；画不出来（没有 document、数据不够）时返回 null */
export function pointerImage(p: Extract<RdpPointer, { kind: 'bitmap' }>, box: { w: number; h: number }): string | null {
  if (typeof document === 'undefined' || p.rgba.length < p.w * p.h * 4) return null;
  const src = document.createElement('canvas');
  src.width = p.w;
  src.height = p.h;
  const g = src.getContext('2d');
  if (!g) return null;
  g.putImageData(new ImageData(p.rgba.slice(0, p.w * p.h * 4), p.w, p.h), 0, 0);
  if (box.w === p.w && box.h === p.h) return src.toDataURL('image/png');
  const out = document.createElement('canvas');
  out.width = box.w;
  out.height = box.h;
  const o = out.getContext('2d');
  if (!o) return null;
  o.imageSmoothingQuality = 'high';
  o.drawImage(src, 0, 0, box.w, box.h);
  return out.toDataURL('image/png');
}

/**
 * 远程指针对应的 CSS cursor 值。factor 是指针图像的一个像素在本机占几个 CSS 像素。
 * 藏起来的、画在画面里的（inFrame）为 none；图像画不出来时退回 default
 */
export function pointerCss(p: StreamPointer, factor: number): string {
  if (p.kind === 'hidden' || p.kind === 'inFrame') return 'none';
  if (p.kind !== 'bitmap') return 'default';
  const box = cursorBox(p, factor);
  const url = box ? pointerImage(p, box) : null;
  return box && url ? `url("${url}") ${box.hotX} ${box.hotY}, default` : 'default';
}
