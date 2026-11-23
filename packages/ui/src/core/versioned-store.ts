import { PersistentStore } from './storage';
import { Store } from './store';

// 数据里带 version 字段的存储（连接清单、私钥库清单）。
// 读到比自己新的版本时只读：内存里照常能看，但不写回本地存储，免得旧版本把新数据改坏
//（docs/handbook/data.md「格式版本和迁移」第 1 条；调试版和正式版共用数据，见 pitfalls.md）。

/** raw 是更新版本的 EverShell 写的（version 比 current 大） */
export function isNewerVersion(raw: unknown, current: number): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const v = (raw as { version?: unknown }).version;
  return typeof v === 'number' && Number.isFinite(v) && v > current;
}

export class VersionedStore<T> extends PersistentStore<T> {
  private readonly state: { future: boolean };

  constructor(key: string, fallback: T, normalize: (raw: unknown, fallback: T) => T, version: number) {
    // 启动时和别的窗口写了之后都会走 normalize，在这里记下读到的版本
    const state = { future: false };
    super(key, fallback, (raw, fb) => {
      state.future = isNewerVersion(raw, version);
      return normalize(raw, fb);
    });
    this.state = state;
  }

  /** 本地存的是更新版本写的数据：不写回，界面上提示只读、不让修改 */
  get readOnly(): boolean {
    return this.state.future;
  }

  override set(next: T | ((prev: T) => T)): void {
    // 只读时只改内存（例如同步拉下来的记录），不写回本地存储、不广播给其他窗口
    if (this.readOnly) Store.prototype.set.call(this, next);
    else super.set(next);
  }
}
