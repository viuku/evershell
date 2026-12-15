import { describe, expect, it } from 'vitest';
import type { RdpExit } from '../../../types';
import { RECONNECT_LIMIT_MS, reconnectText, retryDelay, secondsLeft, shouldRetry } from '../reconnect';

describe('自动重连的间隔', () => {
  it('第 1～4 次是 1、2、4、8 秒，之后每次 8 秒', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((n) => retryDelay(n, 0))).toEqual([1000, 2000, 4000, 8000, 8000, 8000, 8000]);
  });

  it('从断开算起满 5 分钟就不再重连', () => {
    expect(RECONNECT_LIMIT_MS).toBe(300_000);
    expect(retryDelay(30, 299_999)).toBe(8000);
    expect(retryDelay(30, 300_000)).toBeNull();
    expect(retryDelay(1, 400_000)).toBeNull();
  });

  it('attempt 不合法时按第 1 次算', () => {
    expect(retryDelay(0, 0)).toBe(1000);
    expect(retryDelay(-3, 0)).toBe(1000);
    expect(retryDelay(Number.NaN, 0)).toBe(1000);
  });
});

describe('哪些断开自动重连', () => {
  const exit = (kind: RdpExit['kind']): RdpExit => ({ kind, message: null });

  it('只有网络类断开重连；密码错、被挤下线、协议错误、本机关闭都不重连', () => {
    expect(shouldRetry(exit('network'))).toBe(true);
    expect(shouldRetry(exit('auth'))).toBe(false);
    expect(shouldRetry(exit('server'))).toBe(false);
    expect(shouldRetry(exit('protocol'))).toBe(false);
    expect(shouldRetry(exit('closed'))).toBe(false);
  });
});

describe('倒计时的秒数', () => {
  it('向上取整，不出现负数', () => {
    expect(secondsLeft(10_000, 2_001)).toBe(8);
    expect(secondsLeft(10_000, 2_000)).toBe(8);
    expect(secondsLeft(10_000, 9_999)).toBe(1);
    expect(secondsLeft(10_000, 10_000)).toBe(0);
    expect(secondsLeft(10_000, 12_000)).toBe(0);
  });
});

describe('等待重连时的文字', () => {
  it('倒计时和第几次重试', () => {
    expect(reconnectText({ attempt: 3, at: 14_000 }, 10_000)).toEqual({
      title: '连接已断开，将在 4 秒后重新连接',
      detail: '网络中断（第 3 次重试）',
    });
  });
});
