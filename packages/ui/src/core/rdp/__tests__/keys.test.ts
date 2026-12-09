import { describe, expect, it } from 'vitest';
import { isAppShortcut, RdpKeyboard, translateKey } from '../keys';

const down = (code: string, repeat = false) => ({ code, type: 'keydown' as const, repeat });
const up = (code: string) => ({ code, type: 'keyup' as const, repeat: false });

const press = (key: string, code: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
  key,
  code,
  metaKey: !!mods.meta,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
});

describe('translateKey', () => {
  it('按 KeyboardEvent.code 原样发按下、松开', () => {
    expect(translateKey(down('KeyA'), true, true)).toEqual({ t: 'key', code: 'KeyA', down: true });
    expect(translateKey(up('KeyA'), true, true)).toEqual({ t: 'key', code: 'KeyA', down: false });
    expect(translateKey(down('AltLeft'), true, true)).toEqual({ t: 'key', code: 'AltLeft', down: true });
  });

  it('按住不放时的重复按下照样发（Windows 靠重复的按下连续出字）', () => {
    expect(translateKey(down('KeyA', true), true, true)).toEqual({ t: 'key', code: 'KeyA', down: true });
  });

  it('Mac 上开着「⌘ 键当作 Ctrl 键」：左右 ⌘ 发左右 Ctrl', () => {
    expect(translateKey(down('MetaLeft'), true, true)).toEqual({ t: 'key', code: 'ControlLeft', down: true });
    expect(translateKey(up('MetaRight'), true, true)).toEqual({ t: 'key', code: 'ControlRight', down: false });
    // 旧浏览器叫 OSLeft
    expect(translateKey(down('OSLeft'), true, true)).toEqual({ t: 'key', code: 'ControlLeft', down: true });
  });

  it('关着时 ⌘ 发 Windows 键；不是 Mac 时这项不起作用', () => {
    expect(translateKey(down('MetaLeft'), false, true)).toEqual({ t: 'key', code: 'MetaLeft', down: true });
    expect(translateKey(down('OSRight'), false, true)).toEqual({ t: 'key', code: 'MetaRight', down: true });
    expect(translateKey(down('MetaLeft'), true, false)).toEqual({ t: 'key', code: 'MetaLeft', down: true });
  });

  it('认不出的键不发', () => {
    expect(translateKey(down(''), true, true)).toBeNull();
    expect(translateKey(down('Unidentified'), true, true)).toBeNull();
  });
});

describe('isAppShortcut：应用自己的快捷键不发给 Windows', () => {
  it('Mac：⌘W、⌘T、⌘O、⌘1～9、⇧⌘[ ]、⌃⌘F 留给应用', () => {
    expect(isAppShortcut(press('w', 'KeyW', { meta: true }), true)).toBe(true);
    expect(isAppShortcut(press('t', 'KeyT', { meta: true }), true)).toBe(true);
    expect(isAppShortcut(press('o', 'KeyO', { meta: true }), true)).toBe(true);
    expect(isAppShortcut(press('3', 'Digit3', { meta: true }), true)).toBe(true);
    expect(isAppShortcut(press('}', 'BracketRight', { meta: true, shift: true }), true)).toBe(true);
    expect(isAppShortcut(press('f', 'KeyF', { meta: true, ctrl: true }), true)).toBe(true);
  });

  it('Mac：⌘C、⌘V、⌘A、⌘Z 交给 Windows；终端专用的 ⌘F、⌘K 和复制会话 ⇧⌘D 远程桌面没有，也交给 Windows', () => {
    for (const k of ['c', 'v', 'a', 'z', 'f', 'k']) {
      expect(isAppShortcut(press(k, `Key${k.toUpperCase()}`, { meta: true }), true)).toBe(false);
    }
    expect(isAppShortcut(press('d', 'KeyD', { meta: true, shift: true }), true)).toBe(false);
  });

  it('Esc 交给 Windows（全屏时也不拿来退出全屏）；普通按键交给 Windows', () => {
    expect(isAppShortcut(press('Escape', 'Escape'), true)).toBe(false);
    expect(isAppShortcut(press('Escape', 'Escape'), false)).toBe(false);
    expect(isAppShortcut(press('a', 'KeyA'), true)).toBe(false);
    expect(isAppShortcut(press('Delete', 'Delete', { ctrl: true, alt: true }), true)).toBe(false);
  });

  it('Windows / Linux：Ctrl+Shift+W 这类和 Ctrl+Tab、Ctrl+数字留给应用，Ctrl+C 交给 Windows，F11 全屏', () => {
    expect(isAppShortcut(press('W', 'KeyW', { ctrl: true, shift: true }), false)).toBe(true);
    expect(isAppShortcut(press('Tab', 'Tab', { ctrl: true }), false)).toBe(true);
    expect(isAppShortcut(press('2', 'Digit2', { ctrl: true }), false)).toBe(true);
    expect(isAppShortcut(press('F11', 'F11'), false)).toBe(true);
    expect(isAppShortcut(press('c', 'KeyC', { ctrl: true }), false)).toBe(false);
    expect(isAppShortcut(press('w', 'KeyW', { ctrl: true }), false)).toBe(false);
  });
});

describe('RdpKeyboard', () => {
  it('Mac：按着 ⌘ 时按下的键收不到松开，⌘ 松开时替它们补发松开（在 ⌘ 之前）', () => {
    const kb = new RdpKeyboard(true, true);
    expect(kb.handle(down('MetaLeft'))).toEqual([{ t: 'key', code: 'ControlLeft', down: true }]);
    expect(kb.handle(down('KeyC'))).toEqual([{ t: 'key', code: 'KeyC', down: true }]);
    // 系统不给 KeyC 的 keyup
    expect(kb.handle(up('MetaLeft'))).toEqual([
      { t: 'key', code: 'KeyC', down: false },
      { t: 'key', code: 'ControlLeft', down: false },
    ]);
    // 下一次 ⌘ 不再补
    kb.handle(down('MetaLeft'));
    expect(kb.handle(up('MetaLeft'))).toEqual([{ t: 'key', code: 'ControlLeft', down: false }]);
  });

  it('收到了松开的键不重复补；两个 ⌘ 都松开才补', () => {
    const kb = new RdpKeyboard(false, true);
    kb.handle(down('MetaLeft'));
    kb.handle(down('MetaRight'));
    kb.handle(down('KeyA'));
    kb.handle(down('KeyB'));
    expect(kb.handle(up('KeyA'))).toEqual([{ t: 'key', code: 'KeyA', down: false }]);
    expect(kb.handle(up('MetaLeft'))).toEqual([{ t: 'key', code: 'MetaLeft', down: false }]);
    expect(kb.handle(up('MetaRight'))).toEqual([
      { t: 'key', code: 'KeyB', down: false },
      { t: 'key', code: 'MetaRight', down: false },
    ]);
  });

  it('按着 ⌘ 时按的修饰键照常有松开，不补', () => {
    const kb = new RdpKeyboard(true, true);
    kb.handle(down('MetaLeft'));
    kb.handle(down('ShiftLeft'));
    expect(kb.handle(up('MetaLeft'))).toEqual([{ t: 'key', code: 'ControlLeft', down: false }]);
  });

  it('不是 Mac 时不补', () => {
    const kb = new RdpKeyboard(true, false);
    kb.handle(down('MetaLeft'));
    kb.handle(down('KeyC'));
    expect(kb.handle(up('MetaLeft'))).toEqual([{ t: 'key', code: 'MetaLeft', down: false }]);
  });

  it('Mac 的大写锁定键：打开时只有按下、关掉时只有松开，每次都发一整次按下松开', () => {
    const kb = new RdpKeyboard(true, true);
    const full = [
      { t: 'key', code: 'CapsLock', down: true },
      { t: 'key', code: 'CapsLock', down: false },
    ];
    expect(kb.handle(down('CapsLock'))).toEqual(full);
    expect(kb.handle(up('CapsLock'))).toEqual(full);
    // 别的系统照常
    expect(new RdpKeyboard(true, false).handle(down('CapsLock'))).toEqual([{ t: 'key', code: 'CapsLock', down: true }]);
  });

  it('releaseAll：发一次全部松开，之前记的待补松开清掉', () => {
    const kb = new RdpKeyboard(true, true);
    kb.handle(down('MetaLeft'));
    kb.handle(down('KeyV'));
    expect(kb.releaseAll()).toEqual([{ t: 'releaseAll' }]);
    kb.handle(down('MetaLeft'));
    expect(kb.handle(up('MetaLeft'))).toEqual([{ t: 'key', code: 'ControlLeft', down: false }]);
  });

  it('改「⌘ 键当作 Ctrl 键」后按新设置发', () => {
    const kb = new RdpKeyboard(true, true);
    kb.setCmdAsCtrl(false);
    expect(kb.handle(down('MetaLeft'))).toEqual([{ t: 'key', code: 'MetaLeft', down: true }]);
  });
});
