import { describe, expect, it } from 'vitest';
import { duplicateSessionLabel, tabKeyAction } from '../platform';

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
