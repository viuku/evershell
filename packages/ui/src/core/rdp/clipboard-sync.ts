// 远程桌面的文字剪贴板，防止来回打架（docs/specs/remote-desktop.md「剪贴板」，借鉴 RustDesk）：
// - 连接时本机剪贴板里就有的内容不推过去（基准）；
// - 从 Windows 来的文字写进本机后，再读到它时不当成本机新复制的传回去，不然 Windows 那边的富文本
//   （比如从 Excel 复制的表格）会被换成纯文字；
// - 写进本机失败时，本机剪贴板还是原来的，原来的内容也不能当成新复制的推过去，把 Windows 那边刚复制的盖掉。
//
// 做法：记两样东西，本机剪贴板现在是什么（local）、Windows 剪贴板现在的文字是什么（remote），
// 读到本机剪贴板时和 local 比，变了才算新复制的；新复制的和 remote 一样也不用推。
// 高性能模式还同步图片：剪贴板换成图片时把对应的一边记成「不是文字」（localOther、remoteOther）。

export class ClipboardSync {
  /** 本机剪贴板现在的内容：上次读到的，或刚从 Windows 写进去的。undefined 表示还不知道（没给基准） */
  private local: string | null | undefined;
  /** 写进本机之前 local 是什么，写失败时退回 */
  private beforeRemote: string | null | undefined;
  /** Windows 剪贴板现在的文字：它给的，或推过去的 */
  private remote: string | null = null;

  /**
   * baseline：连接时本机剪贴板里的文字，读不到时为 null。
   * 不给（undefined）表示还不知道：之后第一次读到的当作基准，不推
   */
  constructor(baseline?: string | null) {
    this.local = baseline;
    this.beforeRemote = baseline;
  }

  /** 已经知道连接时本机剪贴板里是什么 */
  get hasBaseline(): boolean {
    return this.local !== undefined;
  }

  /** Windows 那边复制了 text，接着要写进本机剪贴板（在写之前调） */
  fromRemote(text: string): void {
    this.beforeRemote = this.local;
    this.local = text;
    this.remote = text;
  }

  /** fromRemote 之后写进本机剪贴板失败：本机剪贴板还是原来的 */
  remoteWriteFailed(text: string): void {
    if (this.local === text) this.local = this.beforeRemote;
  }

  /**
   * 本机剪贴板现在不是文字了（复制了图片，或远程的图片写进了本机；高性能模式，core/stream/clipboard-image.ts）。
   * 还没有基准时它就是基准。之后再复制和以前一样的文字也算新复制的
   */
  localOther(): void {
    this.local = null;
  }

  /** Windows 剪贴板现在不是文字了（发过去了图片，或它复制了图片）：之后本机的文字和它以前的一样也要推 */
  remoteOther(): void {
    this.remote = null;
  }

  /** 读到本机剪贴板是 text：要推给 Windows 就返回 text，否则返回 null */
  localChanged(text: string): string | null {
    const first = this.local === undefined;
    if (text === this.local) return null;
    this.local = text;
    if (first || text === this.remote) return null;
    this.remote = text;
    return text;
  }
}
