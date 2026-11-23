import { describe, expect, it } from 'vitest';
import type { CloudCategory, SyncStatus } from '../sync';
import {
  COMPARE_TEXT,
  COUNT_CATEGORY,
  COUNT_LABELS,
  cloudColumns,
  cloudEmptyText,
  cloudLoadError,
  formatClock,
  formatCloudTime,
  formatReadAt,
  formatUsage,
  newPasswordError,
  overwriteConfirm,
  relativeTime,
  statusDetail,
  statusTip,
  statusWord,
  tombstoneText,
  visibleCloudItems,
} from '../sync-text';

const base: SyncStatus = {
  state: 'ok',
  lastSyncAt: null,
  message: '',
  server: 'https://sync.example.com',
  account: 'ops',
  deviceName: 'MacBook Pro',
  counts: { servers: 0, folders: 0, keys: 0, snippets: 0, history: 0, recents: 0, knownHosts: 0 },
};

const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

describe('同步状态的文字', () => {
  it('六种状态各有一个词', () => {
    expect(['off', 'syncing', 'ok', 'offline', 'error', 'relogin'].map((s) => statusWord(s as SyncStatus['state']))).toEqual([
      '未开启',
      '正在同步…',
      '已同步',
      '离线',
      '同步失败',
      '需重新登录',
    ]);
  });

  it('今天的同步时间只写时分秒，别的日子带月日', () => {
    const now = at(2026, 10, 28, 15, 0);
    expect(formatClock(at(2026, 10, 28, 14, 32, 5), now)).toBe('14:32:05');
    expect(formatClock(at(2026, 10, 27, 9, 3), now)).toBe('10-27 09:03');
  });

  it('悬停提示和状态条', () => {
    const now = at(2026, 10, 28, 15, 0);
    const ok = { ...base, lastSyncAt: at(2026, 10, 28, 14, 32, 5) };
    expect(statusTip(ok, now)).toBe('上次同步：14:32:05');
    expect(statusDetail(ok, now)).toBe('上次同步 14:32:05');
    expect(statusTip({ ...base, state: 'off' }, now)).toBe('单击开启云同步');
    expect(statusTip({ ...base, state: 'offline' }, now)).toBe('无法连接同步服务器，网络恢复后将自动同步');
    expect(statusDetail({ ...base, state: 'error', message: '部分数据无法解密' }, now)).toBe('部分数据无法解密');
  });

  it('设备最后在线', () => {
    const now = at(2026, 10, 28, 15, 0);
    expect(relativeTime(now - 20_000, now)).toBe('刚刚');
    expect(relativeTime(now - 3 * 60_000, now)).toBe('3 分钟前');
    expect(relativeTime(now - 5 * 3600_000, now)).toBe('5 小时前');
    expect(relativeTime(now - 2 * 86400_000, now)).toBe('2 天前');
  });

  it('新密码的检查', () => {
    expect(newPasswordError('short', 'short')).toBe('同步密码至少需要 8 位');
    expect(newPasswordError('long enough', 'long enougH')).toBe('两次输入的密码不一致');
    expect(newPasswordError('long enough', 'long enough')).toBeNull();
  });
});

describe('云端数据窗口的文字', () => {
  const category = (over: Partial<CloudCategory>): CloudCategory => ({
    key: 'server',
    label: '服务器',
    columns: ['名称', '地址', '文件夹'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    count: 0,
    items: [],
    ...over,
  });
  const item = (compare: CloudCategory['items'][number]['compare']) => ({ fields: ['x'], modifiedAt: 1, modifiedBy: 'Mac mini', compare });

  it('同步窗口的七格都对得上一类', () => {
    expect(COUNT_LABELS.map(([key]) => COUNT_CATEGORY[key])).toEqual(['server', 'folder', 'key', 'snippet', 'history', 'recent', 'known-host']);
  });

  it('表头：比较的类别最后是「本机」，历史命令、最近连接没有', () => {
    expect(cloudColumns(category({}))).toEqual(['名称', '地址', '文件夹', '修改时间', '修改设备', '本机']);
    expect(cloudColumns(category({ columns: ['命令', '会话'], timeLabel: '时间', deviceLabel: '设备', compared: false }))).toEqual([
      '命令',
      '会话',
      '时间',
      '设备',
    ]);
  });

  it('「本机」一列的文字和悬停提示', () => {
    expect(Object.values(COMPARE_TEXT).map((c) => c.label)).toEqual(['一致', '仅本机', '本机较新', '仅云端', '云端较新']);
    expect(COMPARE_TEXT.localNewer.tip).toBe('本机修改尚未上传');
    expect(COMPARE_TEXT.cloudNewer.tip).toBe('云端修改尚未同步到本机');
    expect(COMPARE_TEXT.same.tip).toBe('');
  });

  it('只显示与本机不同的', () => {
    const servers = category({ items: [item('same'), item('cloudOnly'), item('localNewer')] });
    expect(visibleCloudItems(servers, false)).toHaveLength(3);
    expect(visibleCloudItems(servers, true).map((i) => i.compare)).toEqual(['cloudOnly', 'localNewer']);
    const history = category({ key: 'history', compared: false, items: [item(null), item(null)] });
    expect(visibleCloudItems(history, false)).toHaveLength(2);
    expect(visibleCloudItems(history, true)).toEqual([]);
    expect(cloudEmptyText(true)).toBe('该类别中的数据与本机一致');
    expect(cloudEmptyText(false)).toBe('暂无数据');
  });

  it('时间、空间、删除记录', () => {
    expect(formatCloudTime(at(2026, 11, 23, 9, 5, 30))).toBe('11-23 09:05');
    expect(formatCloudTime(0)).toBe('—');
    expect(formatReadAt(at(2026, 11, 23, 14, 32, 5))).toBe('读取于 14:32:05');
    expect(formatUsage(1.2 * 1024 * 1024, 50 * 1024 * 1024)).toBe('已用 1.2 MB / 50 MB');
    expect(formatUsage(0, 50 * 1024 * 1024)).toBe('已用 0 B / 50 MB');
    expect(tombstoneText(14)).toBe('另有 14 条删除记录');
    expect(tombstoneText(0)).toBe('');
  });

  it('读取失败去掉引擎给的前半句', () => {
    expect(cloudLoadError('读取云端数据失败：部分数据无法解密')).toBe('无法读取云端数据：部分数据无法解密');
    // 连不上时原样显示，不叠两个「无法」
    expect(cloudLoadError('无法连接同步服务器：网络未连接')).toBe('无法连接同步服务器：网络未连接');
  });

  it('覆盖的确认框用实际算出来的数字', () => {
    const local = overwriteConfirm('local', { updated: 2, added: 1, removed: 3 });
    expect(local.title).toBe('确定要以云端数据覆盖本机吗？');
    expect(local.message).toBe(
      '本机尚未上传的修改将丢失：本机将更新 2 项、新增 1 项，删除仅存在于本机的 3 项。窗口布局、外观等本机设置以及历史命令、最近连接不受影响。该操作无法撤销。',
    );
    expect(local.okText).toBe('覆盖本机');
    const cloud = overwriteConfirm('cloud', { updated: 2, added: 2, removed: 1 });
    expect(cloud.title).toBe('确定要以本机数据覆盖云端吗？');
    expect(cloud.message).toBe(
      '云端将更新 2 项、新增 2 项，删除仅存在于云端的 1 项，其他设备同步后随之更新。其他设备尚未上传的修改可能被覆盖。历史命令和最近连接不受影响。该操作无法撤销。',
    );
    expect(cloud.okText).toBe('覆盖云端');
  });
});
