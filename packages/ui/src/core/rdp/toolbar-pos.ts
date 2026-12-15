import { readJson, writeJson } from '../storage';

// 远程桌面画面顶端那道小横条可以左右拖（docs/specs/remote-desktop.md「借鉴 RustDesk 加的四样」），
// 位置按连接记在本机：{ [服务器 id]: 横条中心在画面宽度上的比例 0～1 }。
// 只是界面状态：不进云同步（core/sync/ 按集合白名单收数据）、不进导出文件。

export const TOOLBAR_POS_KEY = 'evershell.rdp-toolbar.v1';
/** 最多记这么多台，多了丢最早记的 */
export const TOOLBAR_POS_MAX = 200;
/** 没记过时在正中 */
export const DEFAULT_TOOLBAR_POS = 0.5;

/** 读出来的记录，按记的先后排（最早的在前）；坏数据跳过 */
function load(): [string, number][] {
  const raw = readJson<unknown>(TOOLBAR_POS_KEY, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]));
}

/** 这台连接的横条位置；临时连接（serverId 为 null）、没记过时为 0.5 */
export function toolbarPos(serverId: string | null): number {
  if (serverId === null) return DEFAULT_TOOLBAR_POS;
  const hit = load().find(([id]) => id === serverId);
  return hit ? clamp(hit[1]) : DEFAULT_TOOLBAR_POS;
}

/** 记下横条位置（拖完松手时调）。临时连接不记；超出 0～1 的限在两端 */
export function saveToolbarPos(serverId: string | null, pos: number): void {
  if (serverId === null || !Number.isFinite(pos)) return;
  const entries = load().filter(([id]) => id !== serverId);
  entries.push([serverId, clamp(pos)]);
  // Object.fromEntries 定义的是自有属性，服务器 id 是 __proto__ 这类名字也不会改到原型上。
  // 写不进去（存储满、不可用）不弹框：只是横条位置，下次回到正中
  writeJson(TOOLBAR_POS_KEY, Object.fromEntries(entries.slice(-TOOLBAR_POS_MAX)), { report: false });
}

function clamp(v: number): number {
  return Math.min(1, Math.max(0, v));
}
