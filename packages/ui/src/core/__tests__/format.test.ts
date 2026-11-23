import { describe, expect, it } from 'vitest';
import { formatEta } from '../format';

describe('formatEta', () => {
  it('不会出现 60 秒', () => {
    expect(formatEta(119.6)).toBe('剩余 2 分 0 秒');
    expect(formatEta(59.6)).toBe('剩余 1 分 0 秒');
    expect(formatEta(60)).toBe('剩余 1 分 0 秒');
  });

  it('不到 1 秒按 1 秒算，分和秒照常拆', () => {
    expect(formatEta(0.2)).toBe('剩余 1 秒');
    expect(formatEta(42)).toBe('剩余 42 秒');
    expect(formatEta(61.2)).toBe('剩余 1 分 2 秒');
    expect(formatEta(3599.5)).toBe('剩余 60 分 0 秒');
  });

  it('算不出来时不显示', () => {
    expect(formatEta(Number.NaN)).toBe('');
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe('');
    expect(formatEta(-1)).toBe('');
  });
});
