import type { DropZone, TearOff } from '../types';
import type { MoveBlock } from './session-move';

// 标签拖成小窗、小窗拖回标签栏（docs/specs/tab-windows.md「拖动」）。
// 拖出：标签上按下、拖离标签栏，平台亮出一个跟着指针走的小窗（Rust 跟随，网页不用再报位置），松手后走「移到新窗口」的流程。
// 拖回：小窗的标题栏是系统拖动，平台拿主窗口报的标签栏范围和插入位置比对指针，这里只算这些位置。
// 并排的一对整对当一个单位（docs/specs/split-view.md「以后做拖动标签时」），由 core/tab-list.ts 的 dropTargets 保证。

/** 按下后移动不到这么多像素算单击 */
export const TEAR_CLICK_PX = 5;
/** 指针离开标签栏上下超过这么多像素算拖出 */
export const TEAR_OUT_PX = 20;

export interface Point {
  x: number;
  y: number;
}

/** 网页坐标里的一块范围 */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const inside = (p: Point, b: Box) => p.x >= b.left && p.x <= b.right && p.y >= b.top && p.y <= b.bottom;

/** 主窗口给拖出用的几样（App 接到「移到新窗口」的流程上）。sessionId 是被拖的会话标签 */
export interface TabTearHost {
  /** 现在不能移的原因（core/session-move.ts 的 moveBlock）；能移为 null */
  block(sessionId: string): MoveBlock | null;
  /** 拖出：平台亮出一个跟着指针走的小窗 */
  begin(sessionId: string): Promise<TearOff>;
  /**
   * 在标签栏外松手：走移出流程，把包交给这个小窗（失败时由它收起小窗、会话在原位接回）。
   * 兑现时移出已经结束（移成了，标签已从标签栏拿走；或没移成，会话已在原位接回），标签栏这才撤掉空位
   */
  drop(sessionId: string, tear: TearOff): Promise<void>;
  /** 在标签栏外松手、但不能移：说明原因 */
  blocked(block: MoveBlock): void;
  /** 小窗没亮出来，在标签栏外松了手 */
  failed(err: unknown): void;
}

/**
 * - pressed：按下了，还没动（或动了不到 TEAR_CLICK_PX，松手照单击处理）
 * - dragging：动了，还在标签栏附近（不做栏内排序，松手什么也不做）
 * - torn：拖出了，小窗跟着指针走，标签原位是空位
 * - handing：在标签栏外松了手，正在把会话交给小窗（移出流程还没结束），原位仍是空位，不让标签先闪回原位
 * - blocked：拖出了，但会话现在不能移（不亮出小窗）
 * - done：结束
 */
export type TearPhase = 'pressed' | 'dragging' | 'torn' | 'handing' | 'blocked' | 'done';

/** 一次在标签上的按下到松手。指针事件由标签栏转进来，坐标都是网页坐标 */
export class TabTear {
  private state: TearPhase = 'pressed';
  private everMoved = false;
  /** 亮出来的小窗；没亮出来为 null（错误在 beginError） */
  private tear: Promise<TearOff | null> | null = null;
  private beginError: unknown = null;
  private block: MoveBlock | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly start: Point,
    private readonly host: TabTearHost,
    private readonly onPhase?: (phase: TearPhase) => void,
  ) {}

  get phase(): TearPhase {
    return this.state;
  }

  /** 动过（超过单击的距离）：松手后的单击不再算选中标签 */
  get moved(): boolean {
    return this.everMoved;
  }

  /** bar：标签栏现在的范围 */
  move(p: Point, bar: Box): void {
    if (this.state === 'pressed') {
      if (Math.hypot(p.x - this.start.x, p.y - this.start.y) < TEAR_CLICK_PX) return;
      this.everMoved = true;
      this.set('dragging');
    }
    if (this.state !== 'dragging') return;
    if (p.y >= bar.top - TEAR_OUT_PX && p.y <= bar.bottom + TEAR_OUT_PX) return;
    const block = this.host.block(this.sessionId);
    if (block) {
      this.block = block;
      this.set('blocked');
      return;
    }
    this.tear = this.host.begin(this.sessionId).catch((err: unknown) => {
      this.beginError = err;
      return null;
    });
    this.set('torn');
  }

  /** 松手。回到了标签栏上等于没拖；在标签栏外松手时空位留到移出结束（handing） */
  up(p: Point, bar: Box): void {
    const phase = this.state;
    if (phase === 'handing' || phase === 'done') return;
    const back = inside(p, bar);
    const pending = this.tear;
    if (phase !== 'torn' || !pending || back) {
      this.set('done');
      if (phase === 'blocked' && !back && this.block) this.host.blocked(this.block);
      if (phase === 'torn' && back) void pending?.then((tear) => tear?.cancel());
      return;
    }
    this.set('handing');
    void pending
      .then((tear) => (tear ? this.host.drop(this.sessionId, tear) : this.host.failed(this.beginError)))
      .catch(() => {})
      .finally(() => this.set('done'));
  }

  /** Esc（以及指针被系统收走）：拖出中马上收起小窗、标签回原位。返回这个键是不是被拖动用掉了 */
  escape(): boolean {
    const phase = this.state;
    if (phase === 'pressed' || phase === 'handing' || phase === 'done') return false;
    this.set('done');
    if (phase === 'torn') void this.tear?.then((tear) => tear?.cancel());
    return true;
  }

  private set(phase: TearPhase): void {
    this.state = phase;
    this.onPhase?.(phase);
  }
}

// ---------- 拖回：标签栏能插入的位置 ----------

/** 标签栏上一块元素的范围；id 是它所属单位的标签编号（组的名字块、并排的一对都算进打头的那个标签） */
export interface UnitBox extends Box {
  id: string;
}

export interface TabDropLayout {
  /** 报给平台的范围和各插入位置的 x（DropZone.slots） */
  zone: DropZone;
  /** 每个插入位置插在哪个标签前面，null 是末尾；和 zone.slots 一一对应 */
  befores: (string | null)[];
  /** 每个插入位置画蓝线的地方：x 和那一行的顶边（网页坐标） */
  marks: { x: number; top: number }[];
}

/** 同一行：顶边差不到这么多像素 */
const ROW_SLACK = 2;

/**
 * 标签栏能插入的位置。units 是按标签栏上的顺序量到的各块元素，targets 是 dropTargets 的结果（并排的右半边、组里的信息页不在里面）。
 * 每个目标的位置在它那个单位第一块的左边，末尾在最后一块的右边。标签换了行时只取最后一行：平台只按横坐标找最近的位置，
 * 几行的位置混在一起会对错行，所以指针在标签栏任何地方都对到最后一行（蓝线画在哪就插到哪）
 */
export function tabDropLayout(bar: Box, units: readonly UnitBox[], targets: readonly (string | null)[]): TabDropLayout | null {
  const zone = (slots: number[]): DropZone => ({ x: bar.left, y: bar.top, width: bar.right - bar.left, height: bar.bottom - bar.top, slots });
  const last = units[units.length - 1];
  if (!last) return { zone: zone([]), befores: [], marks: [] };
  const lastTop = Math.max(...units.map((u) => Math.round(u.top)));
  const inLastRow = (u: UnitBox) => Math.abs(Math.round(u.top) - lastTop) <= ROW_SLACK;
  const slots: number[] = [];
  const befores: (string | null)[] = [];
  const marks: { x: number; top: number }[] = [];
  for (const target of targets) {
    const box = target === null ? last : units.find((u) => u.id === target);
    if (!box || !inLastRow(box)) continue;
    const x = target === null ? box.right : box.left;
    slots.push(x);
    befores.push(target);
    marks.push({ x, top: box.top });
  }
  return { zone: zone(slots), befores, marks };
}

/** 两次量到的位置一样（一样就不再报给平台） */
export function sameDropLayout(a: TabDropLayout | null, b: TabDropLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}
