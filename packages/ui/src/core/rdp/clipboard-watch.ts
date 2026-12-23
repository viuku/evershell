import type { ClipboardReadReason } from '../../types';

// 远程桌面（标准、高性能两种模式）什么时候去看本机剪贴板有没有新复制的文字。
//
// 以前只在「画面得到焦点」时看一次。2026-12-20 所有者实测：在 Mac 上复制后回到画面、在 Windows 里粘贴，
// 运行记录里一次读取都没有，文字没有送过去；哪种情况下焦点事件没来没能查实（WebKit 的源码里窗口回到前台时
// 是会补发的）。所以不再只靠这一个时机：挂上时、画面得到焦点时、窗口回到前台时、在画面上按下鼠标或按键时都看，
// 窗口在前台期间每秒再看一次兜底。
//
// 「看」很便宜：桌面端由 Rust 比对系统剪贴板的变更计数，没变就不读内容（apps/desktop 的 clipboard.rs）。
// 读到的文字要不要送给远程由 clipboard-sync.ts 判断，这里只管什么时候去读。

/** 窗口在前台期间隔多久看一次（兜底） */
export const CLIPBOARD_POLL_MS = 1000;
/** 按键、鼠标、定时触发的读取，两次之间至少隔这么久；连续打字时不用每个键都去看 */
export const CLIPBOARD_MIN_GAP_MS = 150;

/** 这些时机不限间隔：发生得少，而且紧接着多半就要粘贴 */
const ALWAYS: ReadonlySet<ClipboardReadReason> = new Set(['mount', 'focus', 'window']);

export class ClipboardWatch {
  private busy = false;
  /** 读的过程中又来了不限间隔的时机：读完再读一次，免得漏掉读到一半时才复制的内容 */
  private again: ClipboardReadReason | null = null;
  private last = Number.NEGATIVE_INFINITY;
  private stopped = false;

  /**
   * read：去读本机剪贴板并交给控制器，读完（或失败）后 resolve。
   * now：给测试换时钟
   */
  constructor(
    private readonly read: (reason: ClipboardReadReason) => Promise<void>,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** 到了该看的时机 */
  kick(reason: ClipboardReadReason): void {
    if (this.stopped) return;
    const always = ALWAYS.has(reason);
    if (this.busy) {
      if (always) this.again = reason;
      return;
    }
    const t = this.now();
    if (!always && t - this.last < CLIPBOARD_MIN_GAP_MS) return;
    this.last = t;
    this.busy = true;
    const done = () => {
      this.busy = false;
      const next = this.again;
      this.again = null;
      if (next) this.kick(next);
    };
    let reading: Promise<void>;
    try {
      reading = this.read(reason);
    } catch {
      done();
      return;
    }
    reading.then(done, done);
  }

  /** 视图摘下：之后不再读 */
  stop(): void {
    this.stopped = true;
    this.again = null;
  }
}
