import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { formatBytes, formatLoad, formatPercent, formatRate, formatUptime, niceCeil, niceCeilBytes } from '../../core/format';
import { spaceLatin } from '../../core/monitor-tables';
import { dragRegion } from '../../core/platform';
import { procSort, sortProcs, type ProcSort } from '../../core/procs';
import { type InfoKind, type MonitorState, type MonitorStore, type SessionInfo } from '../../core/session-manager';
import { barCount, BAR_WIDTH, SLIDE_MS, slideFrom, slideLeft, snapToPixel, stripX } from '../../core/slide';
import { useMaybeStore, useStore } from '../../core/store';
import type { MonitorSnapshot } from '../../types';
import { SyncStatusButton } from '../sync/SyncStatusButton';
import { SidebarToggle } from './SidebarToggle';

interface Props {
  session: SessionInfo | null;
  monitor: MonitorStore | null;
  onToggleSidebar(): void;
  /**
   * 打开当前会话的系统信息 / 进程 / 网络标签页，已经开着就切过去。不给时（小窗没有标签栏，docs/specs/tab-windows.md）
   * 不显示「系统信息」按钮，进程表、网速图只显示、不能点
   */
  onOpenInfo?: (kind: InfoKind) => void;
  /** 单击「同步状态」：打开同步窗口。不给时（小窗不跑云同步）不显示「同步状态」这一行 */
  onOpenSync?: () => void;
  /** 顶部左边让出的宽度，给叠在窗口左上角的系统按钮 */
  leadingInset?: number;
}

/**
 * 左侧状态栏。只订阅当前会话的 MonitorStore，监控刷新时只有这里重绘。
 * 三种状态：没有会话 / 会话断开 / 已连接；已连接但服务器不支持采集时显示提示。
 * 「系统信息」按钮、进程表、网速图点了各打开一个标签页（给了 onOpenInfo 时）
 */
export function MonitorSidebar({ session, monitor, onToggleSidebar, onOpenInfo, onOpenSync, leadingInset }: Props) {
  const state = useMaybeStore(monitor);
  const connected = session?.status === 'connected';
  const snap = connected ? (state?.snapshot ?? null) : null;
  const [copied, setCopied] = useState(false);

  const copyIp = async () => {
    if (!session) return;
    try {
      await navigator.clipboard.writeText(session.host);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {}
  };

  return (
    <aside aria-label="服务器状态" className="sidebar scroll">
      <div className="sidebar__head" style={leadingInset ? { paddingLeft: leadingInset } : undefined} {...dragRegion}>
        <SidebarToggle onToggle={onToggleSidebar} />
      </div>
      <div className="sidebar__body">
        {/* 整行都能点：左边的「同步状态」几个字也打开同步窗口。键盘和读屏走右边的按钮，这里不重复一个焦点 */}
        {onOpenSync && (
          <div
            className="sidebar__row"
            onClick={(e) => {
              if (!(e.target as HTMLElement).closest('button')) onOpenSync();
            }}
          >
            <span>同步状态</span>
            <SyncStatusButton onOpen={onOpenSync} />
          </div>
        )}
        <div className="sidebar__row">
          <span>IP</span>
          {session ? (
            <span className="sidebar__ip">
              <span className="mono sidebar__ipText" title={session.host}>
                {session.host}
              </span>
              <button type="button" className="btn btn--xs" onClick={copyIp}>
                {copied ? '已复制' : '复制'}
              </button>
            </span>
          ) : (
            <span className="muted">-</span>
          )}
        </div>
        {onOpenInfo && (
          <button
            type="button"
            className="btn sidebar__info"
            disabled={!connected}
            title="在新标签页中打开系统信息"
            onClick={() => onOpenInfo('sysinfo')}
          >
            系统信息
          </button>
        )}

        {snap && !snap.supported ? (
          <>
            <div className="sidebar__unsupported">暂不支持该系统的监控</div>
            <Latency key={`ping-${session?.id}`} state={state} snap={snap} />
          </>
        ) : (
          <>
            <div className="sidebar__kv">
              <span>
                运行 <span className="muted">{snap ? formatUptime(snap.uptimeSecs) : '-'}</span>
              </span>
              <span>
                负载 <span className="muted mono sidebar__load">{snap ? formatLoad(snap.load) : '-'}</span>
              </span>
            </div>
            <div className="sidebar__meters">
              <Meter label="CPU" pct={snap?.cpuPercent ?? 0} used="" live={!!snap} />
              <Meter
                label="内存"
                pct={snap && snap.memTotal ? (snap.memUsed / snap.memTotal) * 100 : 0}
                used={snap ? `${formatBytes(snap.memUsed)}/${formatBytes(snap.memTotal)}` : '0/0'}
                live={!!snap}
              />
              <Meter
                label="交换"
                pct={snap && snap.swapTotal ? (snap.swapUsed / snap.swapTotal) * 100 : 0}
                used={snap ? `${formatBytes(snap.swapUsed)}/${formatBytes(snap.swapTotal)}` : '0/0'}
                live={!!snap}
              />
            </div>
            <Procs snap={snap} session={session} onOpen={onOpenInfo && (() => onOpenInfo('procs'))} />
            {/* 换会话时柱状图整个重建，别让两台服务器编号相同的柱子串到一起 */}
            <Net key={`net-${session?.id}`} state={state} snap={snap} monitor={monitor} onOpen={onOpenInfo && (() => onOpenInfo('net'))} />
            <Latency key={`ping-${session?.id}`} state={state} snap={snap} />
            <Disks snap={snap} />
          </>
        )}
      </div>
    </aside>
  );
}

/** 进程表身、网速图：给了 onOpen 时整块是一个按钮（点了打开信息页），没给时只显示 */
function OpenArea({ className, title, onOpen, children }: { className: string; title: string; onOpen?: () => void; children: ReactNode }) {
  if (!onOpen) return <div className={className || undefined}>{children}</div>;
  return (
    <button type="button" className={`${className} sidebar__open`.trim()} title={title} onClick={onOpen}>
      {children}
    </button>
  );
}

function Meter({ label, pct, used, live }: { label: string; pct: number; used: string; live: boolean }) {
  const p = Math.max(0, Math.min(100, pct));
  const warn = p >= 85;
  return (
    <div className="meter">
      <span>{label}</span>
      <div className="meter__track">
        {live && <div className={`meter__fill${warn ? ' meter__fill--warn' : ''}`} style={{ width: `${p}%` }} />}
        <div className={`meter__text${live ? '' : ' muted'}`}>
          <span>{formatPercent(p)}</span>
          <span>{used}</span>
        </div>
      </div>
    </div>
  );
}

function Procs({ snap, session, onOpen }: { snap: MonitorSnapshot | null; session: SessionInfo | null; onOpen?: () => void }) {
  const sort = useStore(procSort);
  const placeholder = !session
    ? '未连接'
    : session.status === 'connecting'
      ? '正在连接…'
      : session.status === 'connected'
        ? '正在采集…'
        : '会话已断开';
  return (
    <div className="sidebar__table">
      <div className="sidebar__th sidebar__th--procs">
        <SortHeader label="内存" by="mem" sort={sort} />
        <SortHeader label="CPU" by="cpu" sort={sort} />
        <span>命令</span>
      </div>
      {snap && snap.procs.length > 0 ? (
        // 表身整块是一个按钮：点了在新标签页看全部进程。表头的排序按钮不在里面
        <OpenArea className="" title="在新标签页中打开进程列表" onOpen={onOpen}>
          {sortProcs(snap.procs, sort).map((p) => (
            <span key={p.pid} className="sidebar__tr sidebar__tr--procs mono">
              <span>{formatBytes(p.memBytes)}</span>
              <span>{p.cpuPercent.toFixed(1)}</span>
              <span className="ellipsis">{p.name}</span>
            </span>
          ))}
        </OpenArea>
      ) : (
        <div className="sidebar__placeholder">{placeholder}</div>
      )}
    </div>
  );
}

/** 进程表能点的表头：点了按这列从高到低排，选中的那列字变亮、带小箭头 */
function SortHeader({ label, by, sort }: { label: string; by: ProcSort; sort: ProcSort }) {
  const on = sort === by;
  return (
    <button
      type="button"
      className={`sidebar__sort${on ? ' sidebar__sort--on' : ''}`}
      aria-pressed={on}
      title={`按${spaceLatin(label)}从高到低排序`}
      onClick={() => procSort.set(by)}
    >
      {label}
      {on && (
        <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
          <polyline points="1.5,3 4,5.5 6.5,3" />
        </svg>
      )}
    </button>
  );
}

function Net({
  state,
  snap,
  monitor,
  onOpen,
}: {
  state: MonitorState | null;
  snap: MonitorSnapshot | null;
  monitor: MonitorStore | null;
  onOpen?: () => void;
}) {
  const samples = snap ? (state?.net ?? []) : [];
  const last = samples[samples.length - 1];
  /** 图上放得下几根；刻度只看露出来的那些，正在滑出去的那根不算 */
  const [visible, setVisible] = useState(NET_BARS);
  const max = niceCeilBytes(Math.max(1024, ...samples.slice(-visible).map((s) => Math.max(s.rx, s.tx))));
  const ifaces = snap?.net.map((n) => n.iface) ?? [];
  return (
    <div className="sidebar__chart">
      <div className="sidebar__chartHead mono">
        <span>
          <span className="up">↑</span>
          {last ? formatRate(last.tx) : '0B/s'}
          {'  '}
          <span className="down">↓</span>
          {last ? formatRate(last.rx) : '0B/s'}
        </span>
        {ifaces.length > 0 ? (
          <>
            <label htmlFor="nic" className="sr-only">
              网卡
            </label>
            <select
              id="nic"
              className="sidebar__nic"
              value={state?.iface ?? ''}
              onChange={(e) => monitor?.setIface(e.target.value || null)}
            >
              <option value="">全部</option>
              {ifaces.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </>
        ) : (
          <span className="muted sidebar__nicText">网卡 ▾</span>
        )}
      </div>
      {snap ? (
        // 图整块是一个按钮：点了在新标签页看网络连接。上面的网卡选择不在里面
        <OpenArea className="sidebar__netPlot" title="在新标签页中打开网络连接" onOpen={onOpen}>
          <span className="sidebar__axis mono">
            <span>{formatBytes(max)}</span>
            <span>{formatBytes((max * 2) / 3)}</span>
            <span>{formatBytes(max / 3)}</span>
          </span>
          <ScrollingBars samples={samples} total={state?.netTotal ?? 0} onVisible={setVisible} className="sidebar__bars--net">
            {(s) => (
              <>
                <span className="sidebar__bar up" style={{ height: barHeight(s.tx, max, 2) }} />
                <span className="sidebar__bar down" style={{ height: barHeight(s.rx, max, 2) }} />
              </>
            )}
          </ScrollingBars>
        </OpenArea>
      ) : (
        <div className="sidebar__emptyPlot sidebar__emptyPlot--net" />
      )}
    </div>
  );
}

function Latency({ state, snap }: { state: MonitorState | null; snap: MonitorSnapshot | null }) {
  const samples = snap ? (state?.ping ?? []) : [];
  const [visible, setVisible] = useState(PING_BARS);
  const max = niceCeil(Math.max(10, ...samples.slice(-visible)));
  const latency = snap?.latencyMs;
  return (
    <div className="sidebar__chart">
      <div className="sidebar__chartHead">
        <span className={snap ? '' : 'muted'}>{latency == null ? '延迟 -- ms' : `${Math.round(latency)} ms`}</span>
        <span className="muted">本机 → 服务器</span>
      </div>
      {snap ? (
        <ScrollingBars samples={samples} total={state?.pingTotal ?? 0} onVisible={setVisible} className="sidebar__bars--ping">
          {(v) => <div className="sidebar__bar accent" style={{ height: v ? barHeight(v, max, 3) : 0 }} />}
        </ScrollingBars>
      ) : (
        <div className="sidebar__emptyPlot sidebar__emptyPlot--ping" />
      )}
    </div>
  );
}

/** 图还没量出宽度时按这个算刻度（量出来马上换） */
const NET_BARS = 86;
const PING_BARS = 103;

/**
 * 往左滚的柱状图，柱子紧挨着没有缝。每根柱子跟着自己那次采样走：新数据从右边滑进来，
 * 其余的一起往左挪一格，最老的从左边滑出去。柱子按采样编号固定身份，高度只在纵轴刻度变了时才变。
 * 图能放几根就画几根，再多画一根，停在左边框外，就是这次刚滑出去的。
 */
function ScrollingBars<T>({
  samples,
  total,
  onVisible,
  className,
  children,
}: {
  samples: T[];
  /** 一共收到过几次采样，最新那根的编号是 total - 1 */
  total: number;
  /** 图上能完整放下几根，量出来时、图变宽时都会叫 */
  onVisible(count: number): void;
  className?: string;
  children(sample: T): ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  /** 第一根柱子的编号；柱子在整排里的位置从它数起，免得编号越来越大 */
  const [base] = useState(() => total);
  const width = useWidth(box);
  const visible = barCount(width);
  useSlide(strip, total, (left) => stripX(width, total - base, left));
  // 量出来的根数变了告诉上面，它算刻度要用
  useLayoutEffect(() => {
    if (visible > 0) onVisible(visible);
  }, [visible, onVisible]);
  const drawn = samples.slice(-(visible + 1));
  return (
    <div ref={box} className={`sidebar__bars${className ? ` ${className}` : ''}`} aria-hidden="true">
      <i className="sidebar__dots" style={{ top: '0%' }} />
      <i className="sidebar__dots" style={{ top: '33.333%' }} />
      <i className="sidebar__dots" style={{ top: '66.667%' }} />
      <div ref={strip} className="sidebar__strip">
        {drawn.map((s, i) => {
          const id = total - drawn.length + i;
          return (
            <div key={id} className="sidebar__slot" style={{ left: (id - base) * BAR_WIDTH, width: BAR_WIDTH }}>
              {children(s)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 一个元素的宽度；元素还没排版时是 0 */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * 整排柱子挪一格：柱子摆好后不再动，来新数据只挪整排（`at(left)` 是离摆好还差 left 格时整排的横向偏移，像素）。
 * 打开时已经有的柱子直接摆好。系统开了“减弱动态效果”时不滑。为什么不用 CSS 过渡和百分比算式见 core/slide.ts
 */
function useSlide(strip: RefObject<HTMLDivElement | null>, total: number, at: (left: number) => number): void {
  const seen = useRef(total);
  /** 上次还差几格没滑完 */
  const left = useRef(0);
  useLayoutEffect(() => {
    const el = strip.current;
    const from = slideFrom(left.current, total - seen.current);
    seen.current = total;
    if (!el) return;
    const place = (slots: number) => {
      left.current = slots;
      el.style.transform = `translateX(${snapToPixel(at(slots), window.devicePixelRatio)}px)`;
    };
    if (from === 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      place(0);
      return;
    }
    const start = performance.now();
    let frame = 0;
    const step = () => {
      const elapsed = performance.now() - start;
      place(slideLeft(from, elapsed));
      if (elapsed < SLIDE_MS) frame = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(frame);
    // at 每次渲染都是新的函数，里面用到的只有 total 和宽度
  }, [strip, total, at(0)]);
}

/** 柱子高度：至少 min%，让很小的值也看得见；超过刻度的（正在滑出去的那根）顶格 */
function barHeight(v: number, max: number, min: number): string {
  return `${Math.min(100, Math.max(min, (v / max) * 100))}%`;
}

function Disks({ snap }: { snap: MonitorSnapshot | null }) {
  // 服务器上的 df 卡住了（常见于挂死的网络盘）：内核给的是上次的结果，这里写明，免得当成实时数据
  const stale = !!snap?.disksStale;
  return (
    <div className="sidebar__table">
      <div className="sidebar__th sidebar__th--disks">
        {stale ? (
          <span className="warn" data-tip="服务器上的磁盘信息采集超时，以下为上次的结果">
            路径 · 未更新
          </span>
        ) : (
          <span>路径</span>
        )}
        <span>可用 / 大小</span>
      </div>
      {snap && snap.disks.length > 0 ? (
        snap.disks.map((d) => {
          const usedPct = d.size ? ((d.size - d.avail) / d.size) * 100 : 0;
          return (
            <div key={d.mount} className={`sidebar__tr sidebar__tr--disks mono${stale ? ' sidebar__tr--stale' : ''}`}>
              <span className="ellipsis">{d.mount}</span>
              <span className={usedPct >= 80 ? 'warn' : ''}>
                {formatBytes(d.avail)} / {formatBytes(d.size)}
              </span>
            </div>
          );
        })
      ) : (
        <div className="sidebar__placeholder sidebar__placeholder--short" />
      )}
    </div>
  );
}
