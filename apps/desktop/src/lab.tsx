/**
 * 拖动实验的两种窗口（调试版专用，标签拖成独立窗口之前的风险实验；用完和 src-tauri/src/lab.rs 一起删）：
 * - `lab`：「拖动实验」窗口。顶上一条假标签栏，中间三个色块（① 网页带着小窗走、② Rust 自己跟着指针挪、
 *   ⑤ Rust 查指针下面是哪个窗口），再下面一行是 ⑤ 的实时结果和 ⑥ 的开关，最下面是结果板
 * - `lab-probe-<n>`：实验小窗。顶上一条是系统拖动区域（③ 拖到假标签栏上，看蓝线和半透明能不能实时出现）；
 *   ⑤ 拖到它上面时 Rust 发事件过来，边框变蓝
 *
 * 计时、读鼠标键、写日志都在 Rust；这里只记网页这一头收到了什么。正式版里 main.tsx 不加载本文件。
 */
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

/** 和 Rust 的 epoch 毫秒比，算事件从 Rust 发出到网页收到隔了多久 */
const now = () => performance.timeOrigin + performance.now();
/** 两边的钟读法不同，差不到 1 毫秒时可能算出负数 */
const since = (sentAt: number) => Math.max(0, now() - sentAt);

/** 指针离开色块多远算「拖出去了」 */
const TEAR = 20;

type Hit = { cell: number | null; insert: number; x: number };
type HoverMsg = { inside: boolean; hit: Hit | null; sentAt: number };
type ReleasedMsg = { kind: 'j' | 'r' | 'drag'; sentAt: number; hit?: Hit | null };
type DropMsg = { line: string; counted: boolean; hit: Hit | null };
/** ⑤ 指针下面是哪个窗口；name 为 null 是这次结束了。below：② 里查的是小窗下面 */
type UnderMsg = { name: string | null; below: boolean };

const CSS = `
.lab, .lab-probe {
  position: fixed; inset: 0; display: flex; flex-direction: column;
  font: 13px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif;
  background: #f5f5f7; color: #1d1d1f; cursor: default;
  user-select: none; -webkit-user-select: none;
}
.lab-tabs { position: relative; flex: none; height: 36px; display: flex; background: #e2e2e6; border-bottom: 1px solid #c8c8cd; }
.lab-tab { width: 150px; display: flex; align-items: center; justify-content: center; border-right: 1px solid #c8c8cd; }
.lab-tab.hot { background: rgba(10, 132, 255, 0.18); }
.lab-tabs-note { margin-left: auto; align-self: center; padding: 0 12px; opacity: 0.55; }
.lab-insert { position: absolute; top: 3px; bottom: 3px; width: 3px; margin-left: -1.5px; border-radius: 2px; background: #0a84ff; }
.lab-mark { position: absolute; bottom: 0; width: 10px; height: 7px; margin-left: -5px; background: #0a84ff; clip-path: polygon(50% 0, 100% 100%, 0 100%); }
.lab-blocks { flex: none; display: flex; gap: 12px; padding: 12px; }
.lab-block {
  flex: 1; height: 104px; padding: 0 18px; border-radius: 10px;
  display: flex; align-items: center; justify-content: center; text-align: center;
  font-size: 17px; font-weight: 600; line-height: 1.4; color: #fff; touch-action: none;
}
.lab-block.j { background: #2f6fde; }
.lab-block.r { background: #278a50; }
.lab-block.p { background: #b4581e; font-size: 15px; }
.lab-row { flex: none; display: flex; align-items: center; gap: 16px; padding: 0 12px 10px; font-size: 13px; }
.lab-row b { font-weight: 600; }
.lab-row label { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.lab-probe.hot { outline: 4px solid #0a84ff; outline-offset: -4px; }
.lab-block.busy { outline: 3px solid #ffd60a; outline-offset: -3px; }
.lab-board {
  flex: 1; min-height: 0; margin: 0 12px 12px; padding: 8px 12px; overflow: auto;
  border-radius: 10px; background: #fff; font-size: 15px; line-height: 1.5;
  user-select: text; -webkit-user-select: text;
}
.lab-board-head { font-size: 12px; opacity: 0.55; }
.lab-line { padding: 4px 0; border-top: 1px solid #e5e5ea; }
.lab-line:first-of-type { border-top: none; }
.lab-strip {
  flex: none; height: 40px; display: flex; align-items: center; padding: 0 10px 0 78px;
  background: #0a84ff; color: #fff; font-size: 12px; font-weight: 600; line-height: 15px;
}
.lab-probe-body { flex: 1; padding: 14px 16px; font-size: 14px; line-height: 1.6; }
.lab-probe-body b { font-size: 18px; }
@media (prefers-color-scheme: dark) {
  .lab, .lab-probe { background: #1c1c1e; color: #ececee; }
  .lab-tabs { background: #333336; border-bottom-color: #48484d; }
  .lab-tab { border-right-color: #48484d; }
  .lab-board { background: #2b2b2e; }
  .lab-line { border-top-color: #3a3a3e; }
}
`;

export default function Lab({ probe }: { probe: boolean }) {
  return (
    <>
      <style>{CSS}</style>
      {probe ? <Probe /> : <Bench />}
    </>
  );
}

/** 实验小窗。在拖动区域按下时先告诉 Rust（这个请求在系统接手拖动之前到），Rust 开始盯指针 */
function Probe() {
  const n = getCurrentWebviewWindow().label.replace('lab-probe-', '');
  // ⑤ 指针被别的窗口按着拖过来时，这个窗口自己收不到指针事件，靠 Rust 告诉它
  const [hot, setHot] = useState(false);
  useEffect(() => {
    const off = getCurrentWebviewWindow().listen<{ hot: boolean }>('lab-hot', (e) => setHot(e.payload.hot));
    return () => void off.then((f) => f());
  }, []);
  return (
    <div className={`lab-probe${hot ? ' hot' : ''}`}>
      {/* 文字直接放在这一层，不包子元素：拖动区域只认直接点在它身上的 */}
      <div
        className="lab-strip"
        data-tauri-drag-region=""
        onPointerDown={(e) => {
          if (e.button === 0) void invoke('lab_q3_arm');
        }}
      >
        ③ 按住这里，拖到上面窗口的假标签栏上，停两秒再松手
      </div>
      <div className="lab-probe-body">
        <b>实验小窗 {n}</b>
        <br />
        拖着它经过「拖动实验」窗口的假标签栏时，看蓝线和半透明是按着的时候就有，还是松手后才出现。
        <br />
        {hot ? '⑤ 指针在本窗口上（边框应为蓝色）' : '⑤ 按住色块 ⑤ 拖到本窗口上时，边框应变蓝'}
      </div>
    </div>
  );
}

/** 色块 ①（方式 J）的状态，网页自己量的数 */
type JState = {
  phase: 'idle' | 'down' | 'out';
  rect: DOMRect | null;
  last: { t: number; x: number; y: number } | null;
  outsideMoves: number;
  maxGap: number;
  maxGapMoving: number;
  openAskedAt: number;
  openDoneAt: number;
  openGap: number;
  movesAfterOpen: number;
  lostCapture: boolean;
  raf: number;
  pos: { x: number; y: number } | null;
};

const freshJ = (): JState => ({
  phase: 'idle',
  rect: null,
  last: null,
  outsideMoves: 0,
  maxGap: 0,
  maxGapMoving: 0,
  openAskedAt: 0,
  openDoneAt: 0,
  openGap: 0,
  movesAfterOpen: 0,
  lostCapture: false,
  raf: 0,
  pos: null,
});

/** 指针在色块外多远 */
function beyond(rect: DOMRect, x: number, y: number) {
  return Math.max(rect.left - x, x - rect.right, rect.top - y, y - rect.bottom, 0);
}

function outsideWindow(e: ReactPointerEvent) {
  return e.clientX < 0 || e.clientY < 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
}

const round = (n: number) => Math.round(n);

function Bench() {
  const [lines, setLines] = useState<string[]>([]);
  const [logPath, setLogPath] = useState('');
  const [hover, setHover] = useState<Hit | null>(null);
  const [busy, setBusy] = useState<'j' | 'r' | 'p' | null>(null);
  const [under, setUnder] = useState<UnderMsg | null>(null);
  const [prevent, setPrevent] = useState(false);
  const preventRef = useRef(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const edges = useRef<number[]>([]);
  const j = useRef<JState>(freshJ());
  const r = useRef<'idle' | 'down' | 'follow'>('idle');
  const q3 = useRef<{ delays: number[]; releaseDelay: number | null }>({ delays: [], releaseDelay: null });

  const add = (line: string) => setLines((l) => [...l, line]);

  // 假标签栏的位置报给 Rust：③ 拿它判断指针在不在上面、在哪一格
  useLayoutEffect(() => {
    const report = () => {
      const bar = tabsRef.current;
      if (!bar) return;
      const box = bar.getBoundingClientRect();
      const tabs = [...bar.querySelectorAll('.lab-tab')].map((el) => el.getBoundingClientRect());
      const lastTab = tabs[tabs.length - 1];
      if (!lastTab) return;
      edges.current = [...tabs.map((t) => t.left - box.left), lastTab.right - box.left];
      void invoke('lab_zone', {
        zone: { x: box.left, y: box.top, width: box.width, height: box.height, edges: edges.current },
      });
    };
    report();
    window.addEventListener('resize', report);
    return () => window.removeEventListener('resize', report);
  }, []);

  // 网页左上角的屏幕坐标只有网页自己量得准（有标题栏时系统把网页内容往下让出标题栏），指针一动就报给 Rust（lab_origin）
  useEffect(() => {
    let last = '';
    const onMove = (e: PointerEvent) => {
      const x = e.screenX - e.clientX;
      const y = e.screenY - e.clientY;
      const key = `${Math.round(x)},${Math.round(y)}`;
      if (key === last) return;
      last = key;
      void invoke('lab_origin', { x, y });
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, []);

  useEffect(() => {
    void invoke<{ logPath: string }>('lab_info').then((i) => setLogPath(i.logPath));
  }, []);

  useEffect(() => {
    boardRef.current?.scrollTo({ top: boardRef.current.scrollHeight });
  }, [lines]);

  // ① 交结果：收到松手时，或者 Rust 读到松手后半秒网页还没收到时
  const reportJ = (up: boolean) => {
    const s = j.current;
    if (s.phase !== 'out') return;
    cancelAnimationFrame(s.raf);
    void invoke('lab_probe_stop', {
      report: {
        up,
        outsideMoves: s.outsideMoves,
        maxGap: s.maxGap,
        maxGapMoving: s.maxGapMoving,
        openMs: s.openDoneAt ? s.openDoneAt - s.openAskedAt : -1,
        openGap: s.openGap,
        movesAfterOpen: s.movesAfterOpen,
        lostCapture: s.lostCapture,
      },
    });
    j.current = freshJ();
    setBusy(null);
  };
  const reportJRef = useRef(reportJ);
  reportJRef.current = reportJ;

  useEffect(() => {
    const w = getCurrentWebviewWindow();
    const offs = [
      w.listen<{ line: string }>('lab-result', (e) => add(e.payload.line)),
      w.listen<HoverMsg>('lab-hover', (e) => {
        // 只数在假标签栏上的（和 Rust 数的「位置通知」对得上），离开时那一条只用来擦掉蓝线
        if (e.payload.inside) q3.current.delays.push(since(e.payload.sentAt));
        setHover(e.payload.inside ? e.payload.hit : null);
      }),
      w.listen<ReleasedMsg>('lab-released', (e) => {
        if (e.payload.kind === 'drag') {
          q3.current.releaseDelay = since(e.payload.sentAt);
          setHover(null);
        } else if (e.payload.kind === 'j' && j.current.phase === 'out') {
          setTimeout(() => reportJRef.current(false), 500);
        }
      }),
      w.listen<UnderMsg>('lab-under', (e) => setUnder(e.payload.name === null ? null : e.payload)),
      w.listen<DropMsg>('lab-drop', (e) => {
        const { delays, releaseDelay } = q3.current;
        q3.current = { delays: [], releaseDelay: null };
        if (!e.payload.counted) {
          add(e.payload.line);
          return;
        }
        const avg = delays.length ? delays.reduce((a, b) => a + b, 0) / delays.length : 0;
        const max = delays.length ? Math.max(...delays) : 0;
        const hit = e.payload.hit;
        const where = !hit
          ? '不在假标签栏上'
          : `${hit.cell === null ? '假标签栏空白处' : `假标签 ${hit.cell + 1} 上`}，插入位置第 ${hit.insert + 1} 位`;
        const web =
          `网页：收到位置通知 ${delays.length} 次，平均延迟 ${round(avg)} 毫秒、最长 ${round(max)} 毫秒；` +
          `松手通知 ${releaseDelay === null ? '没收到' : `${round(releaseDelay)} 毫秒后送到`}；松手位置：${where}`;
        void invoke('lab_log', { line: `③ ${web}` });
        add(`${e.payload.line}｜${web}`);
      }),
    ];
    return () => offs.forEach((p) => void p.then((off) => off()));
  }, []);

  // ⑥ 捕获阶段收 ⌘J 的 keydown，按开关决定 preventDefault；时刻和 Rust 收到菜单事件的时刻比谁先
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.code !== 'KeyJ' || e.repeat) return;
      const at = now();
      if (preventRef.current) e.preventDefault();
      void invoke('lab_key', { at, prevented: preventRef.current });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const togglePrevent = (on: boolean) => {
    preventRef.current = on;
    setPrevent(on);
    void invoke('lab_key_mode', { prevent: on });
  };

  // ───── ① 方式 J ─────
  const jDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    j.current = { ...freshJ(), phase: 'down', rect: e.currentTarget.getBoundingClientRect() };
    void invoke('lab_coord', { x: e.screenX, y: e.screenY });
  };
  const jMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = j.current;
    if (s.phase === 'idle' || !s.rect) return;
    const t = now();
    if (s.phase === 'down') {
      if (beyond(s.rect, e.clientX, e.clientY) <= TEAR) return;
      s.phase = 'out';
      s.openAskedAt = t;
      setBusy('j');
      void invoke('lab_probe_open', { x: e.screenX, y: e.screenY }).then(
        () => {
          s.openDoneAt = now();
        },
        (err: unknown) => add(`① 建小窗失败：${String(err)}`),
      );
    }
    if (outsideWindow(e)) s.outsideMoves += 1;
    if (s.last) {
      const gap = t - s.last.t;
      s.maxGap = Math.max(s.maxGap, gap);
      if (Math.hypot(e.screenX - s.last.x, e.screenY - s.last.y) >= 4) s.maxGapMoving = Math.max(s.maxGapMoving, gap);
      // 这段间隔和「要求建小窗 ~ 建好后 0.5 秒」有重叠
      const openEnd = s.openDoneAt ? s.openDoneAt + 500 : Infinity;
      if (s.last.t <= openEnd && t >= s.openAskedAt) s.openGap = Math.max(s.openGap, gap);
    }
    if (s.openDoneAt && t > s.openDoneAt) s.movesAfterOpen += 1;
    s.last = { t, x: e.screenX, y: e.screenY };
    // 每帧最多让 Rust 挪一次
    s.pos = { x: e.screenX, y: e.screenY };
    if (!s.raf) {
      s.raf = requestAnimationFrame(() => {
        s.raf = 0;
        if (s.pos && j.current === s) void invoke('lab_probe_move', s.pos);
      });
    }
  };
  const jUp = () => {
    if (j.current.phase === 'out') reportJ(true);
    else j.current = freshJ();
  };

  // ───── ② 方式 R ─────
  const rDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    r.current = 'down';
    void invoke('lab_coord', { x: e.screenX, y: e.screenY });
  };
  const rMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (r.current !== 'down') return;
    if (beyond(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY) <= TEAR) return;
    r.current = 'follow';
    setBusy('r');
    void invoke('lab_follow_start').catch((err: unknown) => add(`② 建小窗失败：${String(err)}`));
  };
  const rUp = () => {
    if (r.current === 'follow') void invoke('lab_follow_up');
    r.current = 'idle';
    setBusy(null);
  };

  // ───── ⑤ 指针下面是哪个窗口：按下就让 Rust 开始查，不建窗口 ─────
  const pDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setBusy('p');
    void invoke('lab_point_start');
  };
  const pUp = () => {
    void invoke('lab_point_up');
    setBusy(null);
  };

  const insertAt = hover ? edges.current[Math.min(hover.insert, edges.current.length - 1)] : undefined;

  return (
    <div className="lab">
      <div className="lab-tabs" ref={tabsRef}>
        {[1, 2, 3].map((n) => (
          <div key={n} className={`lab-tab${hover?.cell === n - 1 ? ' hot' : ''}`}>
            假标签 {n}
          </div>
        ))}
        <div className="lab-tabs-note">假标签栏</div>
        {insertAt !== undefined && <div className="lab-insert" style={{ left: insertAt }} />}
        {hover && <div className="lab-mark" style={{ left: hover.x }} />}
      </div>
      <div className="lab-blocks">
        <div
          className={`lab-block j${busy === 'j' ? ' busy' : ''}`}
          onPointerDown={jDown}
          onPointerMove={jMove}
          onPointerUp={jUp}
          onLostPointerCapture={() => {
            if (j.current.phase === 'out') j.current.lostCapture = true;
          }}
        >
          ① 按住我，拖到窗口外面再松手
        </div>
        <div
          className={`lab-block r${busy === 'r' ? ' busy' : ''}`}
          onPointerDown={rDown}
          onPointerMove={rMove}
          onPointerUp={rUp}
        >
          ② 按住我，拖到窗口外面再松手
        </div>
        <div className={`lab-block p${busy === 'p' ? ' busy' : ''}`} onPointerDown={pDown} onPointerUp={pUp}>
          ⑤ 按住我，拖到小窗上停一下，再拖到别的应用的窗口上停一下，松手
        </div>
      </div>
      <div className="lab-row">
        <span>
          {under?.below ? '② 小窗下面' : '指针下面'}：<b>{under?.name ?? '—'}</b>
        </span>
        <span>⑥ 先单击本窗口，再按 ⌘J（菜单栏「实验」中有同一项）</span>
        <label>
          <input type="checkbox" checked={prevent} onChange={(e) => togglePrevent(e.target.checked)} />
          keydown 中 preventDefault
        </label>
      </div>
      <div className="lab-board" ref={boardRef}>
        <div className="lab-board-head">结果（每次实验一行，同时记在 {logPath || '…'}）</div>
        {lines.map((line, i) => (
          <div key={i} className="lab-line">
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}
