// 左边状态栏柱状图的滑动（components/sidebar/MonitorSidebar.tsx）：每来一次新数据整排往左挪一格。
// 柱子摆好后不再动，只用脚本一帧帧挪整排，位置全是像素数。不用 CSS 过渡，也不用带百分比的 calc()：
// macOS 的 WebKit 里，每次刷新给一百来根柱子各重算一遍，内存一直涨（docs/handbook/pitfalls.md「左边状态栏的柱状图让主页面的内存一直涨」）

/** 挪一格用多久，和柱子高度的过渡（styles/sidebar.css 的 .sidebar__bar）一样长 */
export const SLIDE_MS = 300;

/** CSS 的 cubic-bezier(x1, y1, x2, y2)：给时间进度（0~1），返回位置进度 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const at = (a: number, b: number, u: number) => 3 * a * (1 - u) ** 2 * u + 3 * b * (1 - u) * u ** 2 + u ** 3;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    // x 随 u 单调增，二分找到 x(u) = t 的 u
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (at(x1, x2, mid) < t) lo = mid;
      else hi = mid;
    }
    return at(y1, y2, (lo + hi) / 2);
  };
}

/** CSS 的 ease，和柱子高度的过渡同一条曲线 */
const ease = cubicBezier(0.25, 0.1, 0.25, 1);

/** 这次滑动从第几格开始：上次还没滑完就接着滑；最多一格，左边框外只备了一根，再多左边会露出空白 */
export function slideFrom(left: number, steps: number): number {
  return Math.min(1, Math.max(0, left + Math.max(0, steps)));
}

/** 过了 elapsed 毫秒，离摆好还差几格 */
export function slideLeft(from: number, elapsed: number): number {
  return from * (1 - ease(elapsed / SLIDE_MS));
}

/** 每根柱子多宽，像素；整数，任何屏幕上都一样粗细，相邻的柱子没有缝（所有者 2026-12-01 定，照 FinalShell） */
export const BAR_WIDTH = 2;

/** 宽 width 的图能完整放下几根柱子 */
export function barCount(width: number): number {
  return Math.max(0, Math.floor(width / BAR_WIDTH));
}

/**
 * 整排往左挪多少：第 i 根柱子（从 0 起）放在 i * BAR_WIDTH，最新那根的右边正好贴着图的右边。
 * count 是已经有几根；还差 left 格没滑完就往右推 left 格。
 */
export function stripX(width: number, count: number, left: number): number {
  return Math.floor(width) - (count - left) * BAR_WIDTH;
}

/**
 * 把横向位置对齐到屏幕的实际像素点（`ratio` 是屏幕缩放，Retina 是 2）。
 * 柱子是半透明的，停在半个屏幕像素上时相邻两根边缘会叠出描边，滑动中一闪一闪的（所有者 2026-12-01 报）
 */
export function snapToPixel(x: number, ratio: number): number {
  const r = ratio > 0 ? ratio : 1;
  return Math.round(x * r) / r;
}
