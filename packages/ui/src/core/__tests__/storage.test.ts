import { afterEach, describe, expect, it } from 'vitest';
import { onStorageWriteFailure, PersistentStore, readTextStrict, storageFailureKind, writeJson, writeText, type StorageFailure } from '../storage';

/** 假的 localStorage：总量超过 limit 个字符就像浏览器一样抛 QuotaExceededError */
function installStorage(limit = Infinity, broken = false) {
  const data = new Map<string, string>();
  const quota = () => Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
  const used = () => [...data].reduce((n, [k, v]) => n + k.length + v.length, 0);
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem(k: string) {
      if (broken) throw Object.assign(new Error('denied'), { name: 'SecurityError' });
      return data.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      if (broken) throw Object.assign(new Error('denied'), { name: 'SecurityError' });
      const before = data.get(k);
      data.set(k, v);
      if (used() > limit) {
        if (before === undefined) data.delete(k);
        else data.set(k, before);
        throw quota();
      }
    },
    removeItem(k: string) {
      data.delete(k);
    },
  };
  return data;
}

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe('本地存储写失败', () => {
  it('写成功返回 true，空间不足返回 false 并通知原因', () => {
    installStorage(20);
    const seen: StorageFailure[] = [];
    const off = onStorageWriteFailure((f) => seen.push(f));
    expect(writeText('a', 'short')).toBe(true);
    expect(writeText('b', 'x'.repeat(50))).toBe(false);
    expect(writeJson('c', { big: 'y'.repeat(50) })).toBe(false);
    expect(seen).toEqual([
      { key: 'b', kind: 'quota' },
      { key: 'c', kind: 'quota' },
    ]);
    off();
  });

  it('调用方自己报错的（report: false）不通知', () => {
    installStorage(5);
    const seen: StorageFailure[] = [];
    const off = onStorageWriteFailure((f) => seen.push(f));
    expect(writeText('bg', 'x'.repeat(50), { report: false })).toBe(false);
    expect(seen).toEqual([]);
    off();
  });

  it('PersistentStore 写不进去时也通知，内存里照样是新值', () => {
    installStorage(10);
    const seen: StorageFailure[] = [];
    const off = onStorageWriteFailure((f) => seen.push(f));
    const store = new PersistentStore<string[]>('test.storage.list', []);
    store.set(['a very long value that does not fit']);
    expect(store.get()).toEqual(['a very long value that does not fit']);
    expect(seen).toEqual([{ key: 'test.storage.list', kind: 'quota' }]);
    off();
  });

  it('存储被禁用算“不可用”；严格读取读不出来时抛错', () => {
    installStorage(Infinity, true);
    const seen: StorageFailure[] = [];
    const off = onStorageWriteFailure((f) => seen.push(f));
    expect(writeText('a', 'b')).toBe(false);
    expect(seen).toEqual([{ key: 'a', kind: 'unavailable' }]);
    expect(() => readTextStrict('a')).toThrow();
    off();
  });

  it('认得出各浏览器的“空间不足”', () => {
    expect(storageFailureKind({ name: 'QuotaExceededError' })).toBe('quota');
    expect(storageFailureKind({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe('quota');
    expect(storageFailureKind({ code: 22 })).toBe('quota');
    expect(storageFailureKind(new Error('x'))).toBe('unavailable');
    expect(storageFailureKind(null)).toBe('unavailable');
  });
});
