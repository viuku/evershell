import { formatBytesLong } from './format';
import type { CloudCategory, CloudCategoryKey, CloudCompare, CloudItem, OverwriteCounts, SyncCounts, SyncState, SyncStatus } from './sync';

// 同步状态给人看的文字：左上角状态、悬停提示、同步窗口的状态条和设备列表。文案见设计稿
// https://claude.ai/artifact/NDmqP3LDsJnQrT4uELxsbh

const WORDS: Record<SyncState, string> = {
  off: '未开启',
  syncing: '正在同步…',
  ok: '已同步',
  offline: '离线',
  error: '同步失败',
  relogin: '需重新登录',
};

export function statusWord(state: SyncState): string {
  return WORDS[state];
}

/** 同步窗口状态条第二行 */
export function statusDetail(status: SyncStatus, now: number): string {
  switch (status.state) {
    case 'off':
      return '';
    case 'syncing':
      return '正在上传本机修改并获取其他设备的修改';
    case 'ok':
      return status.lastSyncAt ? `上次同步 ${formatClock(status.lastSyncAt, now)}` : '';
    case 'offline':
      return '无法连接同步服务器，网络恢复后将自动同步';
    case 'error':
      return status.message || '同步服务器返回错误，稍后将自动重试';
    case 'relogin':
      return status.message || '登录已失效，请重新登录';
  }
}

/** 左上角状态的悬停提示 */
export function statusTip(status: SyncStatus, now: number): string {
  switch (status.state) {
    case 'off':
      return '单击开启云同步';
    case 'ok':
      return status.lastSyncAt ? `上次同步：${formatClock(status.lastSyncAt, now)}` : '已同步';
    case 'error':
      return '同步失败，单击查看原因';
    case 'relogin':
      return status.message || '登录已失效，单击重新登录';
    default:
      return statusDetail(status, now);
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 今天的只写时分秒，别的日子写月-日 时:分 */
export function formatClock(ms: number, now: number): string {
  const d = new Date(ms);
  const today = new Date(now);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `${time}:${pad(d.getSeconds())}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/** 设备列表的“最后在线” */
export function relativeTime(ms: number, now: number): string {
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

/** 同步窗口“同步内容”的七格，顺序即显示顺序 */
export const COUNT_LABELS: readonly (readonly [keyof SyncCounts, string])[] = [
  ['servers', '台服务器'],
  ['folders', '个文件夹'],
  ['keys', '把私钥'],
  ['snippets', '条快捷命令'],
  ['history', '条历史命令'],
  ['recents', '条最近连接'],
  ['knownHosts', '条服务器指纹'],
];

/** 改密码的检查，能用返回 null */
export function newPasswordError(password: string, again: string): string | null {
  if (password.length < 8) return '同步密码至少需要 8 位';
  if (password !== again) return '两次输入的密码不一致';
  return null;
}

// ---------- 云端数据窗口（docs/specs/sync-admin.md「EverShell 的云端数据」） ----------

/** 同步窗口“同步内容”的七格各打开云端数据的哪一类 */
export const COUNT_CATEGORY: Readonly<Record<keyof SyncCounts, CloudCategoryKey>> = {
  servers: 'server',
  folders: 'folder',
  keys: 'key',
  snippets: 'snippet',
  history: 'history',
  recents: 'recent',
  knownHosts: 'known-host',
};

/** 表头：内容列、时间、设备，和本机比较的类别再加「本机」 */
export function cloudColumns(c: Pick<CloudCategory, 'columns' | 'timeLabel' | 'deviceLabel' | 'compared'>): string[] {
  return [...c.columns, c.timeLabel, c.deviceLabel, ...(c.compared ? ['本机'] : [])];
}

/** 「本机」一列：文字、颜色（same 灰、local 橙、cloud 蓝）、悬停提示 */
export const COMPARE_TEXT: Readonly<Record<CloudCompare, { label: string; tone: 'same' | 'local' | 'cloud'; tip: string }>> = {
  same: { label: '一致', tone: 'same', tip: '' },
  localOnly: { label: '仅本机', tone: 'local', tip: '本机修改尚未上传' },
  localNewer: { label: '本机较新', tone: 'local', tip: '本机修改尚未上传' },
  cloudOnly: { label: '仅云端', tone: 'cloud', tip: '云端修改尚未同步到本机' },
  cloudNewer: { label: '云端较新', tone: 'cloud', tip: '云端修改尚未同步到本机' },
};

/** 勾了「只显示与本机不同的」：比较的类别去掉一致的，不比较的类别（历史命令、最近连接）一行不留 */
export function visibleCloudItems(c: CloudCategory, onlyDiff: boolean): CloudItem[] {
  if (!onlyDiff) return c.items;
  return c.compared ? c.items.filter((i) => i.compare !== null && i.compare !== 'same') : [];
}

/** 表格没有行时的说明 */
export function cloudEmptyText(onlyDiff: boolean): string {
  return onlyDiff ? '该类别中的数据与本机一致' : '暂无数据';
}

/** 表格里的时间：MM-DD HH:mm；没有时间写「—」 */
export function formatCloudTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 顶部一行的「读取于 时:分:秒」 */
export function formatReadAt(ms: number): string {
  const d = new Date(ms);
  return `读取于 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 1.2 MB、50 MB：整数不写“.0” */
function spaceSize(n: number): string {
  return formatBytesLong(n).replace(/\.0 /, ' ');
}

/** 顶部一行的「已用 1.2 MB / 50 MB」 */
export function formatUsage(used: number, quota: number): string {
  return `已用 ${spaceSize(used)} / ${spaceSize(quota)}`;
}

/**
 * 读取失败：「无法读取云端数据：原因」。引擎给的整句是「读取云端数据失败：原因」，去掉前半句；
 * 连不上服务器时引擎给的已经是「无法连接同步服务器：原因」，原样显示，免得两个「无法」叠在一起
 */
export function cloudLoadError(message: string): string {
  if (message.startsWith('无法连接')) return message;
  return `无法读取云端数据：${message.replace(/^读取云端数据失败：/, '')}`;
}

/** 左边类别下面的「另有 N 条删除记录」，0 条时为空串（不显示） */
export function tombstoneText(n: number): string {
  return n > 0 ? `另有 ${n} 条删除记录` : '';
}

/** 两种覆盖的确认框；数字用 CloudData 的 pullPlan（覆盖本机）/ pushPlan（覆盖云端） */
export function overwriteConfirm(direction: 'local' | 'cloud', p: OverwriteCounts): { title: string; message: string; okText: string } {
  if (direction === 'local') {
    return {
      title: '确定要以云端数据覆盖本机吗？',
      message: `本机尚未上传的修改将丢失：本机将更新 ${p.updated} 项、新增 ${p.added} 项，删除仅存在于本机的 ${p.removed} 项。窗口布局、外观等本机设置以及历史命令、最近连接不受影响。该操作无法撤销。`,
      okText: '覆盖本机',
    };
  }
  return {
    title: '确定要以本机数据覆盖云端吗？',
    message: `云端将更新 ${p.updated} 项、新增 ${p.added} 项，删除仅存在于云端的 ${p.removed} 项，其他设备同步后随之更新。其他设备尚未上传的修改可能被覆盖。历史命令和最近连接不受影响。该操作无法撤销。`,
    okText: '覆盖云端',
  };
}
