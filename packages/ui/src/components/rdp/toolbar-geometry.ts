// 画面顶端的小横条和它下面滑出的工具栏（docs/specs/remote-desktop.md「界面」方案 C、「借鉴 RustDesk 加的四样」）。
// 位置、拖动和什么时候滑出都是纯逻辑，放在这里测；横条位置的存取见 core/rdp/toolbar-pos.ts。

/** 横条能接住指针的范围（比画出来的 34 × 4 宽一些、高一些，好对准） */
export const HANDLE_HIT_WIDTH = 56;
/** 工具栏离画面左右边至少留这么多 */
export const TOOLBAR_MARGIN = 8;
/** 按下横条后移动超过这么多像素才算拖，不然算单击（单击直接滑出工具栏） */
export const DRAG_THRESHOLD = 3;
/** 指针在横条上停这么久才滑出，路过不弹 */
export const REVEAL_DELAY_MS = 300;
/** 指针离开工具栏这么久后收回 */
export const HIDE_DELAY_MS = 1000;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** 横条接住指针那块的左边：中心在画面宽度的 pos 处，整块不出画面 */
export function handleLeft(pos: number, viewWidth: number): number {
  return clamp(pos * viewWidth - HANDLE_HIT_WIDTH / 2, 0, Math.max(0, viewWidth - HANDLE_HIT_WIDTH));
}

/** 工具栏的左边：中心对着横条，两边各留 8 像素不出画面；画面比工具栏还窄时居中 */
export function toolbarLeft(pos: number, viewWidth: number, barWidth: number): number {
  if (barWidth + TOOLBAR_MARGIN * 2 >= viewWidth) return Math.round((viewWidth - barWidth) / 2);
  return Math.round(clamp(pos * viewWidth - barWidth / 2, TOOLBAR_MARGIN, viewWidth - barWidth - TOOLBAR_MARGIN));
}

/** 拖动时横条的位置：按下时的位置加上指针挪过的距离占画面宽度的比例，限在 0～1 */
export function dragPos(startPos: number, dx: number, viewWidth: number): number {
  if (!(viewWidth > 0)) return clamp(startPos, 0, 1);
  return clamp(startPos + dx / viewWidth, 0, 1);
}

/**
 * 工具栏什么时候滑出、收回：指针在横条上停 0.3 秒滑出，离开工具栏 1 秒后收回，中途回来不收；
 * 单击横条马上滑出（只靠悬停不够，见 architecture.md 跨平台守则第 4 条）。钉住、键盘焦点在工具栏里时由组件另外让它一直显示
 */
export class ToolbarReveal {
  private shownNow = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly onChange: (shown: boolean) => void) {}

  get shown(): boolean {
    return this.shownNow;
  }

  /** 指针进到横条或工具栏上 */
  enter(): void {
    this.clear();
    if (!this.shownNow) this.timer = setTimeout(() => this.set(true), REVEAL_DELAY_MS);
  }

  /** 指针离开：还没滑出的就不滑出了，已经滑出的 1 秒后收回 */
  leave(): void {
    this.clear();
    if (this.shownNow) this.timer = setTimeout(() => this.set(false), HIDE_DELAY_MS);
  }

  /**
   * 指针确实在工具栏和横条之外（组件在整个页面上盯着指针的位置，见 RdpToolbar）：已经滑出、又没在等着收回时，
   * 开始 1 秒的收回计时。补「离开」事件没来的情况：在工具栏里展开系统的下拉列表、打开菜单再关掉之后，
   * 指针已经在别处，页面却收不到离开，工具栏就一直留着（2026-12-20 所有者报）。指针在外面每动一下都会调，
   * 所以已经在计时的不重新计
   */
  away(): void {
    if (this.shownNow && this.timer === null) this.timer = setTimeout(() => this.set(false), HIDE_DELAY_MS);
  }

  /** 单击横条 */
  showNow(): void {
    this.clear();
    this.set(true);
  }

  /** 开始拖横条：收起来，只挪横条 */
  hideNow(): void {
    this.clear();
    this.set(false);
  }

  dispose(): void {
    this.clear();
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private set(shown: boolean): void {
    this.timer = null;
    if (shown === this.shownNow) return;
    this.shownNow = shown;
    this.onChange(shown);
  }
}
