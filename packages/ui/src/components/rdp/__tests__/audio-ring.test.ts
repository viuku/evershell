import { describe, expect, it } from 'vitest';
import { FADE_MS, MAX_BACKLOG_MS, PcmRing, START_MS } from '../rdp-audio-worklet.js';

const RATE = 1000; // 1 毫秒一帧，好算
const BLOCK = 128;

/** 交错的双声道 PCM：每帧左右都是 value */
function stereo(frames: number, value = 16384): Int16Array {
  return new Int16Array(frames * 2).fill(value);
}

function pull(ring: PcmRing, n = BLOCK): { l: Float32Array; r: Float32Array } {
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  ring.pull(l, r);
  return { l, r };
}

describe('PcmRing：远程桌面声音的缓冲', () => {
  it('参数在规格范围内：攒 100～200 毫秒才开始、积压上限约 1 秒、淡入淡出约 5 毫秒', () => {
    expect(START_MS).toBeGreaterThanOrEqual(100);
    expect(START_MS).toBeLessThanOrEqual(200);
    expect(MAX_BACKLOG_MS).toBe(1000);
    expect(FADE_MS).toBe(5);
    const ring = new PcmRing(48000);
    expect(ring.startFrames).toBe(7200);
    expect(ring.fadeFrames).toBe(240);
  });

  it('不够 150 毫秒不开始，输出静音', () => {
    const ring = new PcmRing(RATE);
    ring.push(stereo(100), 2);
    const { l } = pull(ring);
    expect(ring.playing).toBe(false);
    expect(Array.from(l).every((v) => v === 0)).toBe(true);
    expect(ring.available).toBe(100);
  });

  it('攒够后开始播放，开头淡入，不突然跳到满音量', () => {
    const ring = new PcmRing(RATE);
    ring.push(stereo(200), 2);
    const { l, r } = pull(ring, 20);
    expect(ring.playing).toBe(true);
    expect(l[0]).toBeGreaterThan(0);
    expect(l[0]).toBeLessThan(0.5);
    // 5 毫秒（5 帧）后到满音量 0.5
    expect(l[10]).toBeCloseTo(0.5);
    expect(Array.from(r)).toEqual(Array.from(l));
  });

  it('播空了：淡出到 0，之后补静音，重新攒够才再开始', () => {
    const ring = new PcmRing(RATE);
    ring.push(stereo(160), 2);
    const { l } = pull(ring, 200);
    // 最后几帧在淡出
    expect(l[158]).toBeLessThan(0.5);
    expect(l[159]).toBeLessThan(l[150]!);
    expect(Array.from(l.subarray(160)).every((v) => v === 0)).toBe(true);
    expect(ring.playing).toBe(false);
    ring.push(stereo(50), 2);
    expect(Array.from(pull(ring).l).every((v) => v === 0)).toBe(true);
  });

  it('积压超过 1 秒：丢掉旧的，追到只剩约 150 毫秒', () => {
    const ring = new PcmRing(RATE);
    ring.push(stereo(200), 2);
    pull(ring, 10);
    ring.push(stereo(1200), 2);
    expect(ring.available).toBeGreaterThan(1000);
    pull(ring, 20);
    expect(ring.available).toBeLessThanOrEqual(START_MS);
    expect(ring.available).toBeGreaterThan(START_MS - 25);
  });

  it('还没开始播放时积压太多：直接丢到 150 毫秒', () => {
    const ring = new PcmRing(RATE);
    ring.push(stereo(1500), 2);
    expect(ring.available).toBe(START_MS);
  });

  it('单声道：左右一样', () => {
    const ring = new PcmRing(RATE);
    ring.push(new Int16Array(200).fill(-16384), 1);
    const { l, r } = pull(ring, 20);
    expect(l[15]).toBeCloseTo(-0.5);
    expect(Array.from(r)).toEqual(Array.from(l));
  });

  it('一次给的比缓冲还大：只留最新的，输出都是有效数字', () => {
    const ring = new PcmRing(RATE, 2);
    ring.push(stereo(5000), 2);
    expect(ring.available).toBeLessThanOrEqual(ring.cap);
    for (let i = 0; i < 20; i++) {
      const { l } = pull(ring);
      expect(Array.from(l).every((v) => Number.isFinite(v) && Math.abs(v) <= 1)).toBe(true);
    }
  });
});
