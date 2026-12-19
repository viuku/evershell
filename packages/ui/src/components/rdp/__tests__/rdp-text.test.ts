import { describe, expect, it } from 'vitest';
import type { RdpTabState } from '../../../core/rdp/controller';
import { parseRdpSizeKey, RDP_SIZE_CHOICES, rdpSizeKey, rdpSizeLabel, STREAM_RESOLUTION_LABELS } from '../../../core/connection-form';
import { RECONNECT_WAITING_TEXT } from '../../../core/rdp/reconnect';
import type { SessionInfo } from '../../../core/session-manager';
import { boltAction, DISPLAY_MODES, rdpDimmed, rdpFooter, rdpOverlay, rdpSecurityLine, rdpWhere } from '../rdp-text';

const NOW = 1_000_000;

function rdpState(patch: Partial<RdpTabState> = {}): RdpTabState {
  return {
    width: 0,
    height: 0,
    fingerprint: null,
    tlsVersion: null,
    nla: false,
    reconnect: null,
    clipboardShared: false,
    display: 'fit',
    scale: 100,
    quality: 'smooth',
    resolution: { size: 'follow', width: 1920, height: 1080 },
    ...patch,
  };
}

function session(patch: Partial<SessionInfo> = {}, rdp: Partial<RdpTabState> = {}): SessionInfo {
  return {
    id: 's1',
    serverId: 'srv1',
    name: 'win-test',
    host: '10.1.0.50',
    port: 3389,
    user: 'Administrator',
    status: 'connected',
    fingerprint: null,
    error: null,
    exitCode: null,
    cols: 0,
    rows: 0,
    cwd: null,
    cancelled: false,
    termType: '',
    encoding: '',
    ai: null,
    altScreen: false,
    kind: 'rdp',
    rdp: rdpState(rdp),
    legacy: [],
    ...patch,
  };
}

const CONNECTED = { width: 1600, height: 900, fingerprint: 'AB:CD', tlsVersion: 'TLS 1.3', nla: true, clipboardShared: true };

describe('画面中间的提示', () => {
  it('连着时不显示', () => {
    expect(rdpOverlay(session({}, CONNECTED), NOW)).toEqual({ kind: 'none' });
  });

  it('正在连接：电脑名称和地址，3389 不写端口', () => {
    expect(rdpOverlay(session({ status: 'connecting' }), NOW)).toEqual({
      kind: 'connecting',
      title: '正在连接 win-test…',
      detail: '10.1.0.50',
    });
    expect(rdpOverlay(session({ status: 'connecting', port: 13389 }), NOW)).toMatchObject({ detail: '10.1.0.50:13389' });
  });

  it('自动重连倒计时：秒数和第几次重试', () => {
    const o = rdpOverlay(session({ status: 'connecting' }, { width: 1600, height: 900, reconnect: { attempt: 3, at: NOW + 3200 } }), NOW);
    expect(o).toEqual({ kind: 'reconnect', title: '连接已断开，将在 4 秒后重新连接', detail: '网络中断（第 3 次重试）' });
  });

  it('断开、失败、取消：标题同状态条，写明原因', () => {
    expect(rdpOverlay(session({ status: 'closed', error: '另一个用户登录了该计算机' }), NOW)).toEqual({
      kind: 'ended',
      title: '连接已断开',
      detail: '另一个用户登录了该计算机',
    });
    expect(rdpOverlay(session({ status: 'error', error: '认证失败：用户名或密码不正确' }), NOW)).toMatchObject({ title: '连接失败' });
    expect(rdpOverlay(session({ status: 'closed', cancelled: true, error: '连接已取消' }), NOW)).toMatchObject({ title: '未连接' });
    expect(rdpOverlay(session({ status: 'closed' }), NOW)).toMatchObject({ detail: null });
  });

  it('断开后有过画面才变灰', () => {
    expect(rdpDimmed(session({ status: 'closed' }, { width: 1600, height: 900 }))).toBe(true);
    expect(rdpDimmed(session({ status: 'connecting' }))).toBe(false);
    expect(rdpDimmed(session({}, CONNECTED))).toBe(false);
  });
});

describe('底部状态条', () => {
  it('连着：已连接 · 用户名@主机 · 分辨率 · 剪贴板已共享，显示锁', () => {
    expect(rdpFooter(session({}, CONNECTED))).toEqual({
      dot: 'connected',
      parts: ['已连接', 'Administrator@10.1.0.50', '1600 × 900', '剪贴板已共享'],
      detail: null,
      secure: true,
    });
  });

  it('没共享剪贴板、端口不是 3389', () => {
    expect(rdpFooter(session({ port: 3390 }, { ...CONNECTED, clipboardShared: false })).parts).toEqual([
      '已连接',
      'Administrator@10.1.0.50:3390',
      '1600 × 900',
    ]);
  });

  it('等待自动重连：只写「正在等待重新连接…」，圆点是连接中的颜色，不显示锁', () => {
    expect(rdpFooter(session({ status: 'connecting' }, { ...CONNECTED, reconnect: { attempt: 1, at: NOW } }))).toEqual({
      dot: 'connecting',
      parts: [RECONNECT_WAITING_TEXT],
      detail: null,
      secure: false,
    });
  });

  it('断开：写原因；取消的写「未连接」', () => {
    expect(rdpFooter(session({ status: 'error', error: '网络中断' }))).toMatchObject({
      dot: 'error',
      parts: ['连接失败', 'Administrator@10.1.0.50'],
      detail: '网络中断',
      secure: false,
    });
    expect(rdpFooter(session({ status: 'closed', cancelled: true, error: '连接已取消' })).parts[0]).toBe('未连接');
    expect(rdpFooter(session({ status: 'connecting' })).parts).toEqual(['正在连接…', 'Administrator@10.1.0.50']);
  });

  it('用户名为空时只写主机', () => {
    expect(rdpWhere({ user: '', host: 'pc.lan', port: 3389 })).toBe('pc.lan');
  });
});

describe('锁和工具栏的文字', () => {
  it('锁的第二行：TLS 版本 · 是否用了网络级别身份验证', () => {
    expect(rdpSecurityLine('TLS 1.3', true)).toBe('TLS 1.3 · 网络级别身份验证');
    expect(rdpSecurityLine('TLS 1.2', false)).toBe('TLS 1.2 · 未使用网络级别身份验证');
    expect(rdpSecurityLine(null, true)).toBe('TLS · 网络级别身份验证');
  });

  it('闪电：连着时断开，连接中不响应，断开后重新连接', () => {
    expect(boltAction('connected')).toEqual({ label: '断开', action: 'disconnect' });
    expect(boltAction('connecting')).toEqual({ label: '正在连接…', action: null });
    expect(boltAction('closed')).toEqual({ label: '重新连接', action: 'reconnect' });
    expect(boltAction('error')).toEqual({ label: '重新连接', action: 'reconnect' });
  });

  it('显示方式只剩两项（跟随窗口大小挪到了分辨率里），默认的缩放以适应窗口在最前', () => {
    expect(DISPLAY_MODES.map((m) => m.label)).toEqual(['缩放以适应窗口', '原始大小']);
  });

  it('分辨率三项：菜单和连接设置用同样的名字，菜单里的说明对上设计稿', () => {
    expect(RDP_SIZE_CHOICES.map((c) => [c.size, c.label])).toEqual([
      ['fixed', '固定'],
      ['window', '按窗口大小'],
      ['follow', '跟随窗口大小'],
    ]);
    expect(RDP_SIZE_CHOICES.map((c) => c.menuDesc)).toEqual([null, '按当前窗口大小设置一次，之后保持不变', '调整窗口大小时，分辨率随之更改']);
    expect(STREAM_RESOLUTION_LABELS).toEqual({ fixed: '固定', display: '与远程显示器相同' });
  });

  it('尺寸下拉框的值来回换算', () => {
    expect(rdpSizeKey({ width: 1920, height: 1080 })).toBe('1920x1080');
    expect(parseRdpSizeKey('2560x1440')).toEqual({ width: 2560, height: 1440 });
    expect(parseRdpSizeKey('2560 x 1440')).toBeNull();
    expect(rdpSizeLabel({ width: 1920, height: 1080 })).toBe('1920 × 1080');
  });
});
