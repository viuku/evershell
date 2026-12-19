import { describe, expect, it } from 'vitest';
import { DEFAULT_STREAM } from '../../hosts-store';
import { bitrateChoices, bitrateLabel, displayFps, fpsLabel, streamBitrateKbps, streamFps } from '../settings';

describe('连接时交给后端的码率、帧率', () => {
  it('自动交 null（后端用 30 Mbps 上限），流畅 15、高清 80，自定义按设置并限在范围内', () => {
    expect(streamBitrateKbps(DEFAULT_STREAM)).toBeNull();
    expect(streamBitrateKbps({ bitrate: 'smooth', bitrateMbps: 50 })).toBe(15000);
    expect(streamBitrateKbps({ bitrate: 'high', bitrateMbps: 50 })).toBe(80000);
    expect(streamBitrateKbps({ bitrate: 'custom', bitrateMbps: 100 })).toBe(100000);
    expect(streamBitrateKbps({ bitrate: 'custom', bitrateMbps: 900 })).toBe(150000);
  });

  it('帧率默认按本机显示器的刷新率；自定义可以比显示器高；量不到时按 60', () => {
    expect(streamFps(DEFAULT_STREAM, 120)).toBe(120);
    expect(streamFps(DEFAULT_STREAM, 359.94)).toBe(360);
    expect(streamFps(DEFAULT_STREAM, null)).toBe(60);
    expect(streamFps({ fps: 'custom', customFps: 100 }, 60)).toBe(100);
    expect(displayFps(0)).toBe(60);
    expect(displayFps(Number.NaN)).toBe(60);
  });
});

describe('画质、帧率的写法（设计稿 8.5、8.6）', () => {
  it('「自动」「流畅」「高清」写的是码率上限；自定义选中时写出码率', () => {
    expect(bitrateChoices({ bitrate: 'default', bitrateMbps: 50 })).toEqual([
      { id: 'default', label: '自动', desc: '最高 30 Mbps，随网络情况调整' },
      { id: 'smooth', label: '流畅', desc: '最高 15 Mbps，适合较慢的网络' },
      { id: 'high', label: '高清', desc: '最高 80 Mbps，适合有线网络' },
      { id: 'custom', label: '自定义码率…', desc: null },
    ]);
    expect(bitrateChoices({ bitrate: 'custom', bitrateMbps: 60 }).at(-1)!.label).toBe('自定义码率（60 Mbps）…');
    expect(bitrateLabel('default')).toBe('自动');
    expect(bitrateLabel('smooth')).toBe('流畅（最高 15 Mbps）');
    expect(bitrateLabel('high')).toBe('高清（最高 80 Mbps）');
    expect(bitrateLabel('custom')).toBe('自定义');
  });

  it('帧率', () => {
    expect(fpsLabel(DEFAULT_STREAM, 120)).toBe('跟随本机显示器（120 帧/秒）');
    expect(fpsLabel(DEFAULT_STREAM, null)).toBe('跟随本机显示器');
    expect(fpsLabel({ fps: 'custom', customFps: 100 }, 120)).toBe('自定义（100 帧/秒）');
  });
});
