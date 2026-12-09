import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_TOOLBAR_POS, saveToolbarPos, TOOLBAR_POS_KEY, TOOLBAR_POS_MAX, toolbarPos } from '../toolbar-pos';

let data: Map<string, string>;

beforeEach(() => {
  data = new Map();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
});

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

const stored = () => JSON.parse(data.get(TOOLBAR_POS_KEY) ?? '{}') as Record<string, number>;

describe('远程桌面工具栏横条的位置', () => {
  it('没存过时在正中（0.5）', () => {
    expect(DEFAULT_TOOLBAR_POS).toBe(0.5);
    expect(toolbarPos('srv_a')).toBe(0.5);
  });

  it('按连接存在 evershell.rdp-toolbar.v1 里，读回来一样', () => {
    saveToolbarPos('srv_a', 0.2);
    saveToolbarPos('srv_b', 0.9);
    expect(toolbarPos('srv_a')).toBe(0.2);
    expect(toolbarPos('srv_b')).toBe(0.9);
    expect(stored()).toEqual({ srv_a: 0.2, srv_b: 0.9 });
  });

  it('超出 0～1 的限在两端；不是数字的不存', () => {
    saveToolbarPos('srv_a', -1);
    saveToolbarPos('srv_b', 3);
    saveToolbarPos('srv_c', Number.NaN);
    expect(toolbarPos('srv_a')).toBe(0);
    expect(toolbarPos('srv_b')).toBe(1);
    expect(toolbarPos('srv_c')).toBe(0.5);
    expect('srv_c' in stored()).toBe(false);
  });

  it('临时连接（没有 serverId）不存，读到默认值', () => {
    saveToolbarPos(null, 0.1);
    expect(toolbarPos(null)).toBe(0.5);
    expect(data.has(TOOLBAR_POS_KEY)).toBe(false);
  });

  it('最多存 200 条，多了丢最早存的；再存一次的算最新', () => {
    expect(TOOLBAR_POS_MAX).toBe(200);
    for (let i = 0; i < 200; i++) saveToolbarPos(`srv_${i}`, 0.3);
    // srv_0 又挪了一次，变成最新的
    saveToolbarPos('srv_0', 0.4);
    saveToolbarPos('srv_new', 0.7);
    const keys = Object.keys(stored());
    expect(keys).toHaveLength(200);
    expect(keys).not.toContain('srv_1');
    expect(keys).toContain('srv_0');
    expect(keys[keys.length - 1]).toBe('srv_new');
    expect(toolbarPos('srv_0')).toBe(0.4);
    expect(toolbarPos('srv_1')).toBe(0.5);
  });

  it('存的内容坏了（不是对象、值不是数字）时当作没存过，不报错', () => {
    data.set(TOOLBAR_POS_KEY, '[1,2]');
    expect(toolbarPos('srv_a')).toBe(0.5);
    data.set(TOOLBAR_POS_KEY, '{"srv_a":"左边","srv_b":0.25}');
    expect(toolbarPos('srv_a')).toBe(0.5);
    expect(toolbarPos('srv_b')).toBe(0.25);
    saveToolbarPos('srv_c', 0.6);
    expect(stored()).toEqual({ srv_b: 0.25, srv_c: 0.6 });
    data.set(TOOLBAR_POS_KEY, '不是 JSON');
    expect(toolbarPos('srv_b')).toBe(0.5);
  });

  it('本机存储不可用时读到默认值，存也不报错', () => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
    expect(() => saveToolbarPos('srv_a', 0.3)).not.toThrow();
    expect(toolbarPos('srv_a')).toBe(0.5);
  });
});
