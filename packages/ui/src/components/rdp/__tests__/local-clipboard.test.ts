import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClipboardPlatform } from '../../../types';
import { readLocalClip, readLocalClipboard, writeLocalClipboard } from '../local-clipboard';

/** 浏览器的 navigator.clipboard，记下调了几次 */
function stubBrowser(text: string) {
  const clip = { readText: vi.fn(async () => text), writeText: vi.fn(async (_: string) => {}) };
  vi.stubGlobal('navigator', { clipboard: clip });
  return clip;
}

/** 平台接口（桌面端是 Rust 直接读写系统剪贴板） */
function platform(text: string | null) {
  return {
    readText: vi.fn(async () => text),
    writeText: vi.fn(async (_: string) => {}),
  } satisfies ClipboardPlatform;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readLocalClipboard', () => {
  it('有平台接口时用平台接口，不碰浏览器的（桌面端不弹「粘贴」按钮）', async () => {
    const browser = stubBrowser('浏览器里的');
    const p = platform('系统剪贴板里的');
    expect(await readLocalClipboard(p)).toBe('系统剪贴板里的');
    expect(p.readText).toHaveBeenCalledTimes(1);
    expect(browser.readText).not.toHaveBeenCalled();
  });

  it('平台说没有文字时返回 null', async () => {
    stubBrowser('浏览器里的');
    expect(await readLocalClipboard(platform(null))).toBeNull();
  });

  it('平台接口读取失败时返回 null，也不退回浏览器接口', async () => {
    const browser = stubBrowser('浏览器里的');
    const p = platform('x');
    p.readText.mockRejectedValueOnce(new Error('当前系统暂不支持直接读写剪贴板'));
    expect(await readLocalClipboard(p)).toBeNull();
    expect(browser.readText).not.toHaveBeenCalled();
  });

  it('没有平台接口（网页端）时用浏览器接口', async () => {
    const browser = stubBrowser('浏览器里的');
    expect(await readLocalClipboard()).toBe('浏览器里的');
    expect(await readLocalClipboard(null)).toBe('浏览器里的');
    expect(browser.readText).toHaveBeenCalledTimes(2);
  });

  it('浏览器拒绝读取、或者没有剪贴板接口时返回 null', async () => {
    const browser = stubBrowser('x');
    browser.readText.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    expect(await readLocalClipboard()).toBeNull();
    vi.stubGlobal('navigator', {});
    expect(await readLocalClipboard()).toBeNull();
  });
});

describe('writeLocalClipboard', () => {
  it('有平台接口时写进平台接口，不碰浏览器的', async () => {
    const browser = stubBrowser('');
    const p = platform(null);
    await writeLocalClipboard('来自 Windows', p);
    expect(p.writeText).toHaveBeenCalledWith('来自 Windows');
    expect(browser.writeText).not.toHaveBeenCalled();
  });

  it('平台接口写入失败时 reject', async () => {
    const p = platform(null);
    p.writeText.mockRejectedValueOnce(new Error('写入剪贴板失败'));
    await expect(writeLocalClipboard('x', p)).rejects.toThrow('写入剪贴板失败');
  });

  it('没有平台接口时用浏览器接口；浏览器没有剪贴板接口时 reject', async () => {
    const browser = stubBrowser('');
    await writeLocalClipboard('指纹');
    expect(browser.writeText).toHaveBeenCalledWith('指纹');
    vi.stubGlobal('navigator', {});
    await expect(writeLocalClipboard('指纹', null)).rejects.toThrow('剪贴板不可用');
  });
});

describe('readLocalClip', () => {
  it('平台能分辨文字和图片时用它；没有这项时返回 undefined（调用方改读文字）；读取失败返回 null', async () => {
    const image = { kind: 'image', image: { token: 3, width: 2, height: 2, fromRemote: false, status: 'ready' } } as const;
    const p: ClipboardPlatform = { ...platform('x'), read: vi.fn(async () => image) };
    expect(await readLocalClip(p, 'input')).toEqual(image);
    // 不说要认文件时不认
    expect(p.read).toHaveBeenLastCalledWith('input', false);
    await readLocalClip(p, 'input', true);
    expect(p.read).toHaveBeenLastCalledWith('input', true);
    expect(await readLocalClip(platform('x'))).toBeUndefined();
    expect(await readLocalClip(null)).toBeUndefined();
    const failing: ClipboardPlatform = { ...platform('x'), read: async () => Promise.reject(new Error('读取失败')) };
    expect(await readLocalClip(failing)).toBeNull();
  });
});
