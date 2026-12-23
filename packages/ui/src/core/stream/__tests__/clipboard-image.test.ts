import { describe, expect, it } from 'vitest';
import type { LocalClipImage } from '../../../types';
import { ImageClipboardSync } from '../clipboard-image';

const img = (token: number, o: Partial<LocalClipImage> = {}): LocalClipImage => ({
  token,
  width: 10,
  height: 10,
  fromRemote: false,
  status: 'ready',
  ...o,
});

describe('ImageClipboardSync', () => {
  it('连接时就有的图片是基准，不发；之后新复制的才发，同一张只发一次', () => {
    const s = new ImageClipboardSync();
    expect(s.observe(img(1), true)).toBeNull();
    expect(s.hasBaseline).toBe(true);
    expect(s.observe(img(1), true)).toBeNull();
    expect(s.observe(img(2), true)).toEqual({ send: 2 });
    expect(s.observe(img(2), true)).toBeNull();
  });

  it('基准是文字（或空的）时，第一次复制的图片就发', () => {
    const s = new ImageClipboardSync();
    s.notImage(true);
    expect(s.observe(img(5), true)).toEqual({ send: 5 });
  });

  it('远程来的图片不发回去', () => {
    const s = new ImageClipboardSync();
    s.notImage(true);
    expect(s.observe(img(3, { fromRemote: true }), true)).toBeNull();
    expect(s.observe(img(3, { fromRemote: true }), true)).toBeNull();
    // 之后本机又复制了别的图片：照发
    expect(s.observe(img(4), true)).toEqual({ send: 4 });
  });

  it('过大的只提示一次；无法读取的不提示、不发', () => {
    const s = new ImageClipboardSync();
    s.notImage(true);
    expect(s.observe(img(7, { status: 'tooLarge', width: null, height: null }), true)).toBe('tooLarge');
    expect(s.observe(img(7, { status: 'tooLarge' }), true)).toBeNull();
    expect(s.observe(img(8, { status: 'unreadable' }), true)).toBeNull();
  });

  it('换成文字后又复制了图片：照发', () => {
    const s = new ImageClipboardSync();
    s.notImage(true);
    expect(s.observe(img(1), true)).toEqual({ send: 1 });
    s.notImage(true);
    expect(s.observe(img(2), true)).toEqual({ send: 2 });
  });

  it('没连上时只记基准；连上以后读到的变化才发（同文字）', () => {
    const s = new ImageClipboardSync();
    expect(s.observe(img(1), false)).toBeNull();
    // 没连上期间复制的不记，连上后读到再发
    expect(s.observe(img(2), false)).toBeNull();
    s.notImage(false);
    expect(s.observe(img(2), true)).toEqual({ send: 2 });
  });
});
