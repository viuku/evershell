import { clampCardOffset } from '../stream-layout';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STREAM } from '../../../core/hosts-store';
import type { StreamTabState } from '../../../core/stream/controller';
import { streamFooter, streamOverlay } from '../stream-text';
import { pageRect, sameRect, streamCursorFactor, streamLayout } from '../stream-layout';

const base: StreamTabState = {
  mode: 'performance',
  remoteControl: false,
  remote: null,
  phase: 'live',
  waiting: null,
  recovering: null,
  recoverMessage: null,
  failure: null,
  notice: null,
  width: 2560,
  height: 1440,
  remoteDisplay: null,
  bitrateKbps: 30000,
  fps: 120,
  refreshRate: 120,
  display: 'fit',
  clipboardShared: true,
  settings: DEFAULT_STREAM,
};

describe('画面中间的卡片（设计稿 8.4）', () => {
  it('正在连接、恢复画面、断开', () => {
    expect(streamOverlay(base, 'office-pc')).toEqual({ kind: 'none' });
    expect(streamOverlay({ ...base, phase: 'connecting' }, 'office-pc')).toEqual({ kind: 'connecting', title: '正在连接「office-pc」…', detail: '高性能模式' });
    // 会话切换不重启高性能组件，不写「登录 Windows 后约 30 秒」
    expect(streamOverlay({ ...base, phase: 'recovering', recovering: 'network', recoverMessage: '远程计算机长时间无响应' }, 'pc')).toEqual({
      kind: 'recovering',
      title: '连接已中断，正在重新连接…',
      detail: '最多等待 90 秒。',
      message: '远程计算机长时间无响应',
    });
    expect(streamOverlay({ ...base, phase: 'recovering', recovering: 'network' }, 'pc')).toMatchObject({ message: null });
    expect(streamOverlay({ ...base, phase: 'ended' }, 'pc')).toEqual({ kind: 'ended', title: '连接已断开', detail: null, failed: false });
  });

  it('已连上、在等第一帧时写「正在等待画面…」；验证通过正在切换时中间不显示（进度卡在右下角）', () => {
    expect(streamOverlay({ ...base, phase: 'connecting', waiting: 'firstFrame' }, 'office-pc')).toEqual({
      kind: 'connecting',
      title: '正在等待画面…',
      detail: '已连接「office-pc」· 高性能模式',
    });
    expect(streamOverlay({ ...base, phase: 'connecting' }, 'office-pc', 'switching')).toEqual({ kind: 'none' });
  });

  it('连接失败：警告图标，「使用标准模式」「重试」；授权失效、身份变了给「重新验证」；版本不一致给「更新」', () => {
    const fail = (reason: 'unreachable' | 'revoked' | 'hostChanged' | 'mismatch' | 'busy') => ({ reason, title: 't', message: 'm' });
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('unreachable') }, 'pc')).toEqual({
      kind: 'ended',
      title: 't',
      detail: 'm',
      failed: true,
      caution: true,
      primary: 'retry',
    });
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('busy') }, 'pc')).toMatchObject({ primary: 'retry' });
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('revoked') }, 'pc')).toMatchObject({ primary: 'reverify', note: '重新验证将使用该连接保存的 Windows 账户。' });
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('hostChanged') }, 'pc')).toMatchObject({ primary: 'reverify' });
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('mismatch') }, 'pc')).toMatchObject({ primary: 'update' });
    // 正在重新验证：中间不再留失败的卡片
    expect(streamOverlay({ ...base, phase: 'failed', failure: fail('revoked') }, 'pc', 'enrolling')).toEqual({ kind: 'none' });
  });
});

describe('状态条', () => {
  it('「已连接 · 高性能 · 主机 · 宽 × 高」；连接中不写分辨率；中断后重连时只写「连接已中断，正在重新连接…」', () => {
    expect(streamFooter({ status: 'connected', host: '192.168.1.20' }, base)).toEqual({ dot: 'connected', parts: ['已连接', '高性能', '192.168.1.20', '2560 × 1440'] });
    expect(streamFooter({ status: 'connecting', host: '192.168.1.20' }, { ...base, phase: 'connecting' }).parts).toEqual(['正在连接…', '高性能', '192.168.1.20']);
    expect(streamFooter({ status: 'connecting', host: 'h' }, { ...base, phase: 'recovering' })).toEqual({ dot: 'connecting', parts: ['连接已中断，正在重新连接…'] });
  });
});

describe('视频摆在哪', () => {
  it('缩放以适应窗口：按比例放满、居中，对齐到物理像素', () => {
    expect(streamLayout('fit', { width: 2560, height: 1440 }, { width: 1000, height: 700 }, 2)).toEqual({ left: 0, top: 69, width: 1000, height: 562.5 });
  });

  it('原始大小：一个远程像素对一个物理像素，放不下时按比例缩小（原生图层裁不了）', () => {
    expect(streamLayout('original', { width: 1280, height: 720 }, { width: 1000, height: 700 }, 2)).toEqual({ left: 180, top: 170, width: 640, height: 360 });
    expect(streamLayout('original', { width: 2560, height: 1440 }, { width: 1000, height: 700 }, 1)).toEqual(streamLayout('fit', { width: 2560, height: 1440 }, { width: 1000, height: 700 }, 1));
  });

  it('还不知道远程画面多大时占满整块', () => {
    expect(streamLayout('fit', { width: 0, height: 0 }, { width: 800, height: 600 }, 2)).toEqual({ left: 0, top: 0, width: 800, height: 600 });
  });

  it('交给后端的矩形加上画面区域在网页里的位置；一样的不重复报', () => {
    const r = pageRect(200, 38, { left: 0, top: 10, width: 800, height: 450 }, true);
    expect(r).toEqual({ x: 200, y: 48, width: 800, height: 450, visible: true });
    expect(sameRect(r, { ...r })).toBe(true);
    expect(sameRect(r, { ...r, visible: false })).toBe(false);
    expect(sameRect(null, r)).toBe(false);
  });
});

describe('右下角的卡片可以拖动', () => {
  const base = { left: 700, top: 400, right: 992, bottom: 586 };
  const bounds = { left: 0, top: 40, right: 1006, bottom: 600 };
  it('整张卡片留在画面区域里', () => {
    expect(clampCardOffset({ x: -100, y: -50 }, base, bounds)).toEqual({ x: -100, y: -50 });
    expect(clampCardOffset({ x: -5000, y: -5000 }, base, bounds)).toEqual({ x: -700, y: -360 });
    expect(clampCardOffset({ x: 5000, y: 5000 }, base, bounds)).toEqual({ x: 14, y: 14 });
  });
  it('画面区域比卡片还小时不乱跳', () => {
    const tiny = { left: 0, top: 0, right: 100, bottom: 100 };
    const o = clampCardOffset({ x: 0, y: 0 }, base, tiny);
    expect(Number.isFinite(o.x) && Number.isFinite(o.y)).toBe(true);
  });
});

describe('本机画的远程指针', () => {
  it('跟着画面缩放，视频比远程显示器小时再按 scale 缩', () => {
    // 2560 宽的画面在 1280 CSS 像素里：指针一个像素占半个 CSS 像素
    expect(streamCursorFactor(1280, 2560, 1)).toBe(0.5);
    // 视频按短边上限缩到 1920（scale 0.75）
    expect(streamCursorFactor(1280, 1920, 0.75)).toBe(0.5);
    // 还不知道大小、scale 不合理
    expect(streamCursorFactor(0, 2560, 0.75)).toBe(0.75);
    expect(streamCursorFactor(1280, 2560, Number.NaN)).toBe(0.5);
  });
});
