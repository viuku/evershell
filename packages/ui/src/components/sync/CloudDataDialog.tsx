import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useStore } from '../../core/store';
import {
  clearCloud,
  describeOverwrite,
  hasDifference,
  loadCloudData,
  overwriteCloud,
  overwriteLocal,
  syncStatus,
  type CloudCategory,
  type CloudCategoryKey,
  type CloudData,
} from '../../core/sync';
import {
  COMPARE_TEXT,
  cloudColumns,
  cloudEmptyText,
  cloudLoadError,
  formatCloudTime,
  formatReadAt,
  formatUsage,
  overwriteConfirm,
  tombstoneText,
  visibleCloudItems,
} from '../../core/sync-text';
import { useDialogs } from '../common/Dialogs';
import { SpinnerIcon } from '../common/Icons';
import { Modal } from '../common/Modal';

// 云端数据（设计稿 https://claude.ai/artifact/TpCyRRjK53d97Ux69bxGTy，规格 docs/specs/sync-admin.md「EverShell 的云端数据」）。
// 主窗口里的大弹窗，从同步窗口打开：左边是类别，右边是云端这一类的每一条和本机比的结果，底部三个操作。
// 读取、比较、覆盖、清空都在 core/sync 里，文字在 core/sync-text.ts，这里只管显示。

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 各类别内容列的宽度和字体（下标对应 CloudCategory.columns）；时间、设备、本机三列统一接在后面 */
const LAYOUT: Record<CloudCategoryKey, { grid: string; mono?: number[]; dim?: number[] }> = {
  server: { grid: 'minmax(80px, 1fr) minmax(170px, 1.6fr) minmax(60px, 0.5fr)', mono: [1] },
  folder: { grid: 'minmax(120px, 1fr) minmax(120px, 1fr)' },
  key: { grid: 'minmax(100px, 1fr) 84px minmax(150px, 1.4fr)', mono: [2] },
  secret: { grid: 'minmax(160px, 1.4fr) minmax(90px, 1fr)', dim: [1] },
  snippet: { grid: 'minmax(90px, 1fr) minmax(170px, 1.8fr) minmax(64px, 0.5fr)', mono: [1] },
  history: { grid: 'minmax(220px, 2fr) minmax(90px, 0.6fr)', mono: [0] },
  recent: { grid: 'minmax(140px, 1fr)' },
  'known-host': { grid: 'minmax(130px, 1fr) 84px minmax(150px, 1.4fr)', mono: [0, 2] },
};

function gridOf(c: CloudCategory): string {
  return `${LAYOUT[c.key].grid} 88px 100px${c.compared ? ' 68px' : ''}`;
}

function cellClass(c: CloudCategory, column: number): string {
  const { mono, dim } = LAYOUT[c.key];
  return `ellipsis${mono?.includes(column) ? ' cloud__mono' : ''}${dim?.includes(column) ? ' muted' : ''}`;
}

type Note = { text: string; tone: 'muted' | 'ok' | 'error' };

export function CloudDataDialog({
  initial,
  onClose,
  onClearing,
  onCleared,
}: {
  /** 打开时选中的类别 */
  initial: CloudCategoryKey;
  onClose(): void;
  /** 开始清空时为 true、清空失败时为 false：清空成功后本机退出同步，同步窗口不能再切到登录页 */
  onClearing(on: boolean): void;
  /** 清空成功：关掉云端数据和同步窗口，弹「云端数据已清空」 */
  onCleared(): void;
}) {
  const status = useStore(syncStatus);
  const dialogs = useDialogs();
  const [data, setData] = useState<CloudData | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [progress, setProgress] = useState(0);
  const [cat, setCat] = useState<CloudCategoryKey>(initial);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  // 每次读取编个号，只认最后一次的结果；关掉以后读完的也不要
  const seq = useRef(0);
  const alive = useRef(true);
  const started = useRef(false);

  /** keepNote：覆盖完自动重读时留着那句绿字 */
  const load = (keepNote = false) => {
    const id = ++seq.current;
    const mine = () => alive.current && seq.current === id;
    setPhase('loading');
    setProgress(0);
    if (!keepNote) setNote(null);
    loadCloudData((n) => {
      if (mine()) setProgress(n);
    })
      .then((d) => {
        if (!mine()) return;
        setData(d);
        setPhase('ready');
      })
      .catch((e: unknown) => {
        if (!mine()) return;
        setLoadError(cloudLoadError(errorText(e)));
        setPhase('error');
      });
  };

  // 打开时读一次。引擎同一时间只做一件云端操作，第二次会被拒绝：
  // 开发时 StrictMode 会把这里跑两遍（中间假装卸载一次），所以只在第一次发起，第二遍接着用它的结果
  useEffect(() => {
    alive.current = true;
    if (!started.current) {
      started.current = true;
      load();
    }
    return () => {
      alive.current = false;
    };
  }, []);

  const overwrite = async (direction: 'local' | 'cloud') => {
    if (!data) return;
    const plan = direction === 'local' ? data.pullPlan : data.pushPlan;
    if (!hasDifference(plan)) return dialogs.alert('本机已与云端一致', '无需覆盖。');
    if (!(await dialogs.confirm({ ...overwriteConfirm(direction, plan), danger: true }))) return;
    setBusy(true);
    setNote({ text: direction === 'local' ? '正在覆盖本机…' : '正在覆盖云端…', tone: 'muted' });
    try {
      const counts = await (direction === 'local' ? overwriteLocal() : overwriteCloud());
      setNote({ text: describeOverwrite(direction, counts), tone: 'ok' });
      load(true);
    } catch (e) {
      setNote({ text: errorText(e), tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  /** 清空确认框提交；出错时抛回去，由确认框显示原因、不关 */
  const clear = async (password: string) => {
    setBusy(true);
    setNote({ text: '正在清空云端数据…', tone: 'muted' });
    onClearing(true);
    try {
      await clearCloud(password);
    } catch (e) {
      onClearing(false);
      setBusy(false);
      setNote(null);
      throw e;
    }
    onCleared();
  };

  const current = data?.categories.find((c) => c.key === cat) ?? data?.categories[0] ?? null;
  const tomb = data ? tombstoneText(data.tombstones) : '';
  const ready = phase === 'ready';

  return (
    <Modal title="云端数据" onClose={onClose} width={900} height={640} className="cloud">
      <div className="cloud__bar">
        <span>
          账号 <strong>{data?.account ?? status.account}</strong>
        </span>
        {data && <span className="muted">{formatUsage(data.usedBytes, data.quotaBytes)}</span>}
        {data && <span className="muted">{formatReadAt(data.readAt)}</span>}
        <span className="cloud__spacer" />
        <label className="check">
          <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />
          只显示与本机不同的
        </label>
        <button type="button" className="btn" disabled={phase === 'loading' || busy} onClick={() => load()}>
          刷新
        </button>
      </div>

      <div className="cloud__body">
        <nav className="cloud__nav" aria-label="数据类别">
          {data?.categories.map((c) => (
            <button key={c.key} type="button" className="cloud__cat" aria-pressed={c.key === current?.key} onClick={() => setCat(c.key)}>
              <span className="ellipsis">{c.label}</span>
              <span className="muted">{c.count}</span>
            </button>
          ))}
          {tomb && <span className="cloud__tomb">{tomb}</span>}
        </nav>

        <div className="cloud__main">
          {phase === 'loading' && (
            <div role="status" className="cloud__state">
              <SpinnerIcon size={18} className="spin cloud__spin" />
              <span className="cloud__state-title">正在读取云端数据…</span>
              <span>已读取 {progress} 条</span>
            </div>
          )}
          {phase === 'error' && (
            <div className="cloud__state">
              <span role="alert" className="cloud__state-title">
                {loadError}
              </span>
              <button type="button" className="btn" onClick={() => load()}>
                重试
              </button>
            </div>
          )}
          {ready && current && <CloudTable category={current} onlyDiff={onlyDiff} />}
        </div>
      </div>

      <div className="cloud__foot">
        <button type="button" className="btn" disabled={busy || !ready} onClick={() => void overwrite('local')}>
          以云端为准覆盖本机…
        </button>
        <button type="button" className="btn" disabled={busy || !ready} onClick={() => void overwrite('cloud')}>
          以本机为准覆盖云端…
        </button>
        <button type="button" className="btn cloud__danger" disabled={busy || phase === 'loading'} onClick={() => setClearOpen(true)}>
          清空云端数据…
        </button>
        <span role="status" className={`cloud__status${note ? ` cloud__status--${note.tone}` : ''}`}>
          {note?.text}
        </span>
        <button type="button" className="btn btn-primary cloud__close" data-autofocus onClick={onClose}>
          关闭
        </button>
      </div>

      {clearOpen && <ClearCloudDialog onCancel={() => setClearOpen(false)} onSubmit={clear} />}
    </Modal>
  );
}

function CloudTable({ category, onlyDiff }: { category: CloudCategory; onlyDiff: boolean }) {
  const rows = visibleCloudItems(category, onlyDiff);
  const grid = { gridTemplateColumns: gridOf(category) };
  return (
    <>
      {category.note && <div className="cloud__note">{category.note}</div>}
      <div role="table" aria-label={category.label} className="cloud__table scroll" tabIndex={0}>
        <div role="row" className="grid-head grid-head--sticky cloud__head" style={grid}>
          {cloudColumns(category).map((h) => (
            <span key={h} role="columnheader" className="ellipsis">
              {h}
            </span>
          ))}
        </div>
        {rows.length === 0 ? (
          <div role="row" className="cloud__empty">
            <span role="cell">{cloudEmptyText(onlyDiff)}</span>
          </div>
        ) : (
          rows.map((r, i) => {
            const cmp = r.compare ? COMPARE_TEXT[r.compare] : null;
            return (
              // 云端的条目没有给界面用的 id，表格只读、不重排，用下标即可
              <div key={i} role="row" className="grid-row cloud__row" style={grid}>
                {r.fields.map((text, j) => (
                  <span key={j} role="cell" className={cellClass(category, j)} data-tip={text}>
                    {text}
                  </span>
                ))}
                <span role="cell" className="ellipsis">
                  {formatCloudTime(r.modifiedAt)}
                </span>
                <span role="cell" className="ellipsis" data-tip={r.modifiedBy}>
                  {r.modifiedBy}
                </span>
                {category.compared && (
                  <span role="cell" className={`ellipsis cloud__cmp cloud__cmp--${cmp?.tone ?? 'same'}`} data-tip={cmp?.tip || undefined}>
                    {cmp?.label}
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}

function ClearCloudDialog({ onCancel, onSubmit }: { onCancel(): void; onSubmit(password: string): Promise<void> }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(password);
    } catch (err) {
      // 密码不对等：原因写在框里，框不关，选中密码方便重新输入
      setError(errorText(err));
      setBusy(false);
      input.current?.select();
    }
  };
  // 正在清空时不能关：结果要在这里显示
  const cancel = () => {
    if (!busy) onCancel();
  };

  return (
    <Modal title="确定要清空云端数据吗？" onClose={cancel} width={400} tone="sheet">
      <form className="dialog-body" onSubmit={(e) => void submit(e)}>
        <p className="dialog-message">
          云端保存的全部数据将被删除，所有设备（包括本机）将退出云同步。各设备本机的数据和该账号保留，重新登录后，本机数据将重新上传。该操作无法撤销。
        </p>
        <label htmlFor="cloud-clear-password">请输入同步密码以确认</label>
        <input
          ref={input}
          id="cloud-clear-password"
          className="field"
          type="password"
          value={password}
          autoComplete="current-password"
          onChange={(e) => {
            setPassword(e.target.value);
            setError('');
          }}
        />
        {error && (
          <span role="alert" className="dialog-error">
            {error}
          </span>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={busy} onClick={cancel}>
            取消
          </button>
          <button type="submit" className="btn btn-danger" disabled={!password || busy}>
            {busy ? '正在清空云端数据…' : '清空云端数据'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
