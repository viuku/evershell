import { describe, expect, it } from 'vitest';
import { Framebuffer } from '../framebuffer';

/** w × h 的一块，每个像素四个字节都是 v */
const block = (w: number, h: number, v: number) => new Uint8ClampedArray(w * h * 4).fill(v);
const px = (fb: Framebuffer, x: number, y: number) => fb.data[(y * fb.width + x) * 4];

describe('Framebuffer', () => {
  it('把一块画到对应位置，别处不动', () => {
    const fb = new Framebuffer(4, 3);
    expect(fb.data.length).toBe(4 * 3 * 4);
    fb.blit(1, 1, 2, 2, block(2, 2, 9));
    expect([px(fb, 0, 0), px(fb, 1, 1), px(fb, 2, 2), px(fb, 3, 2), px(fb, 0, 1)]).toEqual([0, 9, 9, 0, 0]);
  });

  it('越界的部分裁掉，行跨度按块的宽度算', () => {
    const fb = new Framebuffer(4, 4);
    const rgba = new Uint8ClampedArray(3 * 2 * 4);
    // 第一行 1、2、3，第二行 4、5、6
    for (let i = 0; i < 6; i++) rgba.fill(i + 1, i * 4, i * 4 + 4);
    fb.blit(2, 3, 3, 2, rgba);
    expect([px(fb, 2, 3), px(fb, 3, 3)]).toEqual([1, 2]);
    expect(fb.data.length).toBe(64);
  });

  it('块的数据比宽高说的短（坏数据）就不画，不越界写', () => {
    const fb = new Framebuffer(4, 4);
    fb.blit(0, 0, 2, 2, block(1, 1, 7));
    expect(fb.data.every((v) => v === 0)).toBe(true);
  });

  it('负坐标、零宽高不出错', () => {
    const fb = new Framebuffer(4, 4);
    fb.blit(-1, -1, 2, 2, block(2, 2, 5));
    expect(px(fb, 0, 0)).toBe(5);
    expect(px(fb, 1, 1)).toBe(0);
    fb.blit(0, 0, 0, 3, new Uint8ClampedArray(0));
  });

  it('改大小：重叠部分留着，新出来的是空的', () => {
    const fb = new Framebuffer(2, 2);
    fb.blit(0, 0, 2, 2, block(2, 2, 3));
    fb.resize(3, 1);
    expect([fb.width, fb.height, fb.data.length]).toEqual([3, 1, 12]);
    expect([px(fb, 0, 0), px(fb, 1, 0), px(fb, 2, 0)]).toEqual([3, 3, 0]);
    fb.resize(3, 1);
    expect(px(fb, 0, 0)).toBe(3);
  });
});
