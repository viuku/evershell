import { describe, expect, it } from 'vitest';
import {
  duplicateSessionLabel,
  fileKeyAction,
  fileKeyLabels,
  fullscreenLabel,
  isFullscreenKey,
  isImeKey,
  isMac,
  rdpCmdKeyText,
  tabKeyAction,
} from '../platform';

const press = (key: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}, code?: string) => ({
  key,
  code,
  metaKey: !!mods.meta,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
});

describe('切标签、复制会话的快捷键', () => {
  it('Mac：⌘1～⌘9、⇧⌘[ / ⇧⌘]、⇧⌘D', () => {
    expect(tabKeyAction(press('1', { meta: true }, 'Digit1'), true)).toEqual({ kind: 'nth', n: 1 });
    expect(tabKeyAction(press('9', { meta: true }, 'Digit9'), true)).toEqual({ kind: 'nth', n: 9 });
    // 法文键盘：数字键不按 Shift 时打出来是 &
    expect(tabKeyAction(press('&', { meta: true }, 'Digit1'), true)).toEqual({ kind: 'nth', n: 1 });
    expect(tabKeyAction(press('{', { meta: true, shift: true }, 'BracketLeft'), true)).toEqual({ kind: 'prev' });
    expect(tabKeyAction(press(']', { meta: true, shift: true }, 'BracketRight'), true)).toEqual({ kind: 'next' });
    expect(tabKeyAction(press('D', { meta: true, shift: true }, 'KeyD'), true)).toEqual({ kind: 'duplicate' });
    expect(tabKeyAction(press('d', { meta: true, shift: true }, 'KeyD'), true)).toEqual({ kind: 'duplicate' });
  });

  it('Mac：别的组合不算', () => {
    expect(tabKeyAction(press('0', { meta: true }, 'Digit0'), true)).toBeNull();
    expect(tabKeyAction(press('1', { ctrl: true }, 'Digit1'), true)).toBeNull();
    expect(tabKeyAction(press('1', { meta: true, alt: true }, 'Digit1'), true)).toBeNull();
    expect(tabKeyAction(press('[', { meta: true }, 'BracketLeft'), true)).toBeNull();
    expect(tabKeyAction(press('d', { meta: true }, 'KeyD'), true)).toBeNull();
    expect(tabKeyAction(press('Tab', { ctrl: true }), true)).toBeNull();
    expect(tabKeyAction(press('1', {}, 'Digit1'), true)).toBeNull();
  });

  it('Windows / Linux：Ctrl+1～9、Ctrl+Tab / Ctrl+Shift+Tab、Ctrl+Shift+D', () => {
    expect(tabKeyAction(press('3', { ctrl: true }, 'Digit3'), false)).toEqual({ kind: 'nth', n: 3 });
    expect(tabKeyAction(press('9', { ctrl: true }, 'Numpad9'), false)).toEqual({ kind: 'nth', n: 9 });
    expect(tabKeyAction(press('Tab', { ctrl: true }), false)).toEqual({ kind: 'next' });
    expect(tabKeyAction(press('Tab', { ctrl: true, shift: true }), false)).toEqual({ kind: 'prev' });
    expect(tabKeyAction(press('D', { ctrl: true, shift: true }, 'KeyD'), false)).toEqual({ kind: 'duplicate' });
  });

  it('Windows / Linux：别的组合不算', () => {
    expect(tabKeyAction(press('1', { meta: true }, 'Digit1'), false)).toBeNull();
    expect(tabKeyAction(press('d', { ctrl: true }, 'KeyD'), false)).toBeNull();
    expect(tabKeyAction(press('{', { ctrl: true, shift: true }, 'BracketLeft'), false)).toBeNull();
    expect(tabKeyAction(press('Tab', {}), false)).toBeNull();
    expect(tabKeyAction(press('Tab', { ctrl: true, alt: true }), false)).toBeNull();
  });

  it('按键文字', () => {
    expect(duplicateSessionLabel(true)).toBe('⇧⌘D');
    expect(duplicateSessionLabel(false)).toBe('Ctrl+Shift+D');
  });
});

describe('输入法的按键不当成回车', () => {
  it('正在选字时按的键是给输入法的', () => {
    expect(isImeKey({ isComposing: true, keyCode: 229 })).toBe(true);
    expect(isImeKey({ isComposing: true, keyCode: 13 })).toBe(true);
  });

  it('Safari / WKWebView 先结束选字再发按键：isComposing 已是 false，但 keyCode 是 229', () => {
    expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true);
  });

  it('没开输入法时的回车照常', () => {
    expect(isImeKey({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});

describe('文件区的剪切、复制、粘贴', () => {
  // 跑测试的这台是什么系统就按什么系统的键：Mac ⌘，其他系统 Ctrl
  const mod = isMac ? { meta: true } : { ctrl: true };

  it('⌘X / ⌘C / ⌘V（其他系统 Ctrl+X / C / V），菜单上的文字对得上', () => {
    expect(fileKeyAction(press('x', mod, 'KeyX'))).toBe('cut');
    expect(fileKeyAction(press('c', mod, 'KeyC'))).toBe('copy');
    expect(fileKeyAction(press('v', mod, 'KeyV'))).toBe('paste');
    expect(fileKeyLabels.copy).toBe(isMac ? '⌘C' : 'Ctrl+C');
  });

  it('和复制路径（⌥⌘C / Ctrl+Shift+C）不冲突', () => {
    const copyPath = isMac ? press('ç', { meta: true, alt: true }, 'KeyC') : press('C', { ctrl: true, shift: true }, 'KeyC');
    expect(fileKeyAction(copyPath)).toBe('copyPath');
    expect(fileKeyAction(press('c', {}, 'KeyC'))).toBeNull();
  });
});

describe('全屏的快捷键（远程桌面）', () => {
  it('Mac ⌃⌘F，其他系统 F11；多按了别的修饰键不算', () => {
    expect(isFullscreenKey(press('f', { meta: true, ctrl: true }, 'KeyF'), true)).toBe(true);
    expect(isFullscreenKey(press('f', { meta: true }, 'KeyF'), true)).toBe(false);
    expect(isFullscreenKey(press('f', { meta: true, ctrl: true, shift: true }, 'KeyF'), true)).toBe(false);
    expect(isFullscreenKey(press('F11', {}, 'F11'), true)).toBe(false);
    expect(isFullscreenKey(press('F11', {}, 'F11'), false)).toBe(true);
    expect(isFullscreenKey(press('F11', { ctrl: true }, 'F11'), false)).toBe(false);
  });

  it('菜单上的写法和按键对得上', () => {
    expect(fullscreenLabel(true)).toBe('⌃⌘F');
    expect(fullscreenLabel(false)).toBe('F11');
  });
});

describe('远程桌面设置里的「键盘」一项', () => {
  it('只有 Mac 有「⌘ 键当作 Ctrl 键」，其他系统不显示', () => {
    expect(rdpCmdKeyText(true)?.label).toBe('⌘ 键当作 Ctrl 键');
    expect(rdpCmdKeyText(false)).toBeNull();
  });
});
