import '../../styles/backup.css';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BACKUP_EXT,
  MAX_BACKUP_BYTES,
  applyRestore,
  backupFileName,
  backupReadOnlyReason,
  collectBackup,
  normalizePassphrase,
  passphraseIssue,
  planRestore,
  readBackupSources,
  secretIdsToCheck,
  type RestorePlan,
} from '../../core/backup';
import {
  ROW_LABELS,
  ROW_ORDER,
  errorText,
  exportSummary,
  isSyncEnabled,
  passphraseHint,
  restoreSummary,
} from '../../core/backup/text';
import { APP_VERSION } from '../../core/app-version';
import { encodeUtf8 } from '../../core/importers/text';
import { revealLabel } from '../../core/platform';
import type { BackupOpenResult, BackupPlatform, SshBackend } from '../../types';
import { SpinnerIcon, SuccessIcon, WarnIcon } from '../common/Icons';
import { Modal } from '../common/Modal';
import { Segmented } from '../common/Segmented';

// 「备份与恢复」窗口（规格 docs/specs/backup.md「界面」，设计稿方案 B：https://claude.ai/artifact/2oXUuWPnxU8Cq6dZYxtxRQ）。
// 顶上的分段控件切换导出、导入。口令只在这个窗口的状态里，导出或导入完就清掉；机密原文不经过这里，由平台取、平台写。

export type BackupMode = 'export' | 'import';

interface Props {
  backend: SshBackend;
  platform: BackupPlatform;
  initialMode?: BackupMode;
  onClose(): void;
}

/** 写进备份外层的软件名和版本，只用于显示 */
const appName = () => (APP_VERSION ? `EverShell ${APP_VERSION}` : 'EverShell');

export function BackupDialog({ backend, platform, initialMode = 'export', onClose }: Props) {
  const [mode, setMode] = useState<BackupMode>(initialMode);
  // 正在加密、解密、写入时不让切换，免得做到一半的结果没处显示
  const [busy, setBusy] = useState(false);
  // 正在加密、解密、写入时 Esc 和红点都不关窗口：关了以后结果照样落地（文件存进下载目录、数据写一半），用户却看不到
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Modal title="备份与恢复" onClose={close} width={520}>
      <div className="bk-mode">
        <Segmented
          options={[
            { id: 'export', label: '导出备份' },
            { id: 'import', label: '导入备份' },
          ]}
          value={mode}
          onChange={(m) => {
            if (!busy) setMode(m);
          }}
          ariaLabel="导出或导入"
          size="small"
        />
      </div>
      {mode === 'export' ? (
        <ExportPanel backend={backend} platform={platform} onClose={onClose} onBusy={setBusy} />
      ) : (
        <ImportPanel backend={backend} platform={platform} onClose={onClose} onBusy={setBusy} />
      )}
    </Modal>
  );
}

interface PanelProps {
  backend: SshBackend;
  platform: BackupPlatform;
  onClose(): void;
  onBusy(busy: boolean): void;
}

/** 组件还在不在：异步做完时窗口可能已经关了 */
function useAlive() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

// ---------- 导出 ----------

function ExportPanel({ backend, platform, onClose, onBusy }: PanelProps) {
  const vault = backend.secrets.available;
  const alive = useAlive();
  /** undefined：正在统计；null：没有可导出的内容 */
  const [summary, setSummary] = useState<string | null | undefined>(undefined);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [where, setWhere] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const { counts, secretIds } = collectBackup(await readBackupSources(backend.secrets));
        const stored = vault && secretIds.length > 0 ? await platform.existingSecrets(secretIds) : [];
        if (alive.current) setSummary(exportSummary(counts, stored.filter((id) => id.endsWith('.password')).length));
      } catch (e) {
        if (alive.current) setError(`无法读取本机数据：${errorText(e)}`);
      }
    })();
  }, [alive, backend.secrets, platform, vault]);

  const issue = passphraseIssue(p1, p2);
  const hint = passphraseHint(issue);
  const ready = !issue && !!summary && !busy;

  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    onBusy(true);
    setError('');
    try {
      // 现读一遍：窗口开着的时候数据可能变了
      const { data, secretIds } = collectBackup(await readBackupSources(backend.secrets));
      const now = new Date();
      const file = await platform.seal(normalizePassphrase(p1), now.toISOString(), appName(), JSON.stringify(data), vault ? secretIds : []);
      // 窗口已经关了就不保存：含全部密码的文件不能在用户看不到的时候落进下载目录
      if (!alive.current) return;
      const saved = await backend.saveFile(backupFileName(now), encodeUtf8(file));
      if (!alive.current) return;
      setP1('');
      setP2('');
      setWhere(saved);
    } catch (err) {
      if (alive.current) setError(`导出失败：${errorText(err)}`);
    } finally {
      onBusy(false);
      if (alive.current) setBusy(false);
    }
  };

  if (where !== null) {
    const reveal = backend.revealInFolder;
    return (
      <>
        <div className="bk-body">
          <div className="bk-done">
            <SuccessIcon size={20} className="bk-done__icon" />
            <div className="bk-done__text">
              {reveal ? (
                <p>
                  已导出至 <span className="mono">{where}</span>
                </p>
              ) : (
                <p>
                  已通过浏览器下载：<span className="mono">{where}</span>
                </p>
              )}
              <p className="bk-muted">请将该文件存放在安全的位置。</p>
            </div>
          </div>
        </div>
        <div className="bk-actions">
          {reveal && (
            <button
              type="button"
              className="btn bk-actions__left"
              onClick={() => void reveal(where).catch((err) => setError(errorText(err)))}
            >
              {revealLabel()}
            </button>
          )}
          {error && (
            <span role="alert" className="bk-error">
              {error}
            </span>
          )}
          <button type="button" className="btn btn-primary bk-actions__main" onClick={onClose}>
            确定
          </button>
        </div>
      </>
    );
  }

  if (busy) {
    return (
      <>
        <div className="bk-body">
          <div className="bk-busy" aria-live="polite">
            <SpinnerIcon size={14} className="bk-spin" />
            正在加密…
          </div>
        </div>
        <div className="bk-actions">
          <span className="bk-actions__left" />
          <button type="button" className="btn" disabled>
            取消
          </button>
          <button type="button" className="btn btn-primary bk-actions__main" disabled>
            导出
          </button>
        </div>
      </>
    );
  }

  const type = show ? 'text' : 'password';
  return (
    <form onSubmit={run}>
      <div className="bk-body">
        <div className="bk-warn">
          <WarnIcon size={14} className="bk-warn__icon" />
          {vault ? (
            <span>
              <b>该文件包含所有服务器的密码和私钥。</b>取得该文件并知道口令的人，即可登录这些服务器。请妥善保管，不要通过聊天工具或公开网盘发送。
            </span>
          ) : (
            <span>
              <b>该文件包含全部连接信息。</b>取得该文件并知道口令的人，即可查看这些内容。请妥善保管，不要通过聊天工具或公开网盘发送。
            </span>
          )}
        </div>
        {summary === undefined && !error && <p className="bk-muted">正在统计…</p>}
        {summary === null && <p>暂无可导出的内容。</p>}
        {summary && <p>{summary}</p>}
        {!vault && <p className="bk-muted">网页版未保存密码和私钥，备份中不含这两项。</p>}
        <div className="bk-form">
          <label className="bk-form__label" htmlFor="bk-pass1">
            口令
          </label>
          <input
            id="bk-pass1"
            className="field"
            type={type}
            value={p1}
            autoComplete="new-password"
            spellCheck={false}
            autoFocus
            onChange={(e) => setP1(e.target.value)}
          />
          <label className="bk-form__label" htmlFor="bk-pass2">
            再次输入口令
          </label>
          <input
            id="bk-pass2"
            className="field"
            type={type}
            value={p2}
            autoComplete="new-password"
            spellCheck={false}
            onChange={(e) => setP2(e.target.value)}
          />
          <span />
          <div className="bk-form__stack">
            <span aria-live="polite" className={hint.tone === 'error' ? 'bk-error' : hint.tone === 'ok' ? 'bk-ok' : 'bk-muted'}>
              {hint.text}
            </span>
            <label className="check">
              <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
              显示口令
            </label>
            <span className="bk-muted">口令无法找回。忘记口令后，该备份将无法打开。</span>
          </div>
        </div>
      </div>
      <div className="bk-actions">
        <span role="alert" className="bk-error bk-actions__left">
          {error}
        </span>
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn btn-primary bk-actions__main" disabled={!ready}>
          导出
        </button>
      </div>
    </form>
  );
}

// ---------- 导入 ----------

type ImportStep =
  | { kind: 'file' }
  | { kind: 'preview'; opened: BackupOpenResult; plan: RestorePlan }
  | { kind: 'done'; lines: string[] };

const STEP_LABELS = ['选择文件', '预览', '完成'];
const stepIndex = (s: ImportStep) => ({ file: 0, preview: 1, done: 2 })[s.kind];

/** 备份时间按本机时区显示到分钟 */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function ImportPanel({ backend, platform, onClose, onBusy }: PanelProps) {
  const vault = backend.secrets.available;
  const alive = useAlive();
  const [step, setStep] = useState<ImportStep>({ kind: 'file' });
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<'reading' | 'decrypting' | 'importing' | null>(null);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState<'local' | 'backup'>('local');
  const fileInput = useRef<HTMLInputElement>(null);

  // 关窗口、切到导出时清掉平台暂存的机密
  useEffect(() => () => void platform.discard().catch(() => {}), [platform]);

  const begin = (what: 'reading' | 'decrypting' | 'importing') => {
    setBusy(what);
    onBusy(true);
    setError('');
  };
  const end = () => {
    onBusy(false);
    if (alive.current) setBusy(null);
  };

  const pickWithPlatform = async (pick: () => Promise<{ name: string; text: string } | null>) => {
    begin('reading');
    try {
      const picked = await pick();
      if (picked && alive.current) setFile(picked);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      end();
    }
  };

  const pickFromBrowser = async (list: FileList | null) => {
    const f = list?.[0];
    if (!f) return;
    begin('reading');
    try {
      if (f.size > MAX_BACKUP_BYTES) throw new Error('备份文件过大（超过 64 MB）');
      let text: string;
      try {
        text = await f.text();
      } catch {
        throw new Error(`无法读取「${f.name}」。如文件存放在云盘中，请先下载到本机后重试`);
      }
      if (alive.current) setFile({ name: f.name, text });
    } catch (e) {
      if (alive.current) setError(errorText(e));
    } finally {
      end();
    }
  };

  const decrypt = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || !pass || busy) return;
    // 本机数据是更新版本写的：导不进去，不必先解密
    const readOnly = backupReadOnlyReason();
    if (readOnly) {
      setError(readOnly);
      return;
    }
    begin('decrypting');
    let opened: BackupOpenResult | null = null;
    try {
      opened = await platform.open(normalizePassphrase(pass), file.text);
      if (!alive.current) {
        await platform.discard();
        return;
      }
      const local = await readBackupSources(backend.secrets);
      const existing = vault ? await platform.existingSecrets(secretIdsToCheck(local, opened.secretIds)) : [];
      const plan = planRestore({ ...local, secretIds: new Set(existing) }, opened.data, opened.secretIds, { vault });
      if (!alive.current) return;
      setPass('');
      setChoice('local');
      setStep({ kind: 'preview', opened, plan });
    } catch (err) {
      // 解开了但后面出错（读本机数据、整理备份内容）：平台暂存的机密不再用得上，马上清掉
      if (opened) void platform.discard().catch(() => {});
      if (alive.current) setError(errorText(err));
    } finally {
      end();
    }
  };

  const runImport = async (plan: RestorePlan) => {
    begin('importing');
    try {
      const result = plan.resolve(choice);
      await applyRestore(result, { backup: platform, secrets: backend.secrets });
      if (alive.current) setStep({ kind: 'done', lines: restoreSummary(result.summary) });
    } catch (err) {
      if (alive.current) setError(`导入失败：${errorText(err)}`);
    } finally {
      end();
    }
  };

  const back = () => {
    void platform.discard().catch(() => {});
    setError('');
    setStep({ kind: 'file' });
  };

  const steps = (
    <div className="bk-steps" aria-label="步骤">
      {STEP_LABELS.map((label, i) => (
        <span key={label}>
          {i > 0 && <span aria-hidden="true">›&nbsp;&nbsp;</span>}
          <span className={i === stepIndex(step) ? 'bk-steps__on' : undefined}>{label}</span>
        </span>
      ))}
    </div>
  );

  if (step.kind === 'done') {
    return (
      <>
        <div className="bk-body">
          {steps}
          <div className="bk-done">
            <SuccessIcon size={20} className="bk-done__icon" />
            <div className="bk-done__text">
              {step.lines.map((line, i) => (
                <p key={i} className={i === 0 ? undefined : 'bk-muted'}>
                  {line}
                </p>
              ))}
            </div>
          </div>
        </div>
        <div className="bk-actions">
          <span className="bk-actions__left" />
          <button type="button" className="btn btn-primary bk-actions__main" onClick={onClose}>
            确定
          </button>
        </div>
      </>
    );
  }

  if (step.kind === 'preview') {
    const { opened, plan } = step;
    const rows = ROW_ORDER.map((kind) => plan.rows.find((r) => r.kind === kind)).filter((r) => r !== undefined);
    const skippedSecrets = plan.rows.reduce((n, r) => n + r.skipped, 0);
    return (
      <>
        <div className="bk-body">
          {steps}
          <p className="bk-muted">
            备份时间：{formatTime(opened.createdAt)} · {opened.app}。请仅导入自己导出的备份。
          </p>
          <table className="bk-table">
            <thead>
              <tr>
                <th>内容</th>
                <th>新增</th>
                <th>已存在</th>
                <th>与本机不同</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.kind}>
                  <td>{ROW_LABELS[r.kind]}</td>
                  <td className={r.added || r.skipped ? undefined : 'bk-table__zero'}>{r.skipped ? `跳过 ${r.skipped}` : r.added}</td>
                  <td className="bk-table__zero">{r.skipped && !r.added ? '—' : r.existing}</td>
                  <td className={r.different ? 'bk-table__diff' : 'bk-table__zero'}>{r.different === null ? '—' : r.different}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {skippedSecrets > 0 && <p className="bk-muted">网页版暂不保存密码和私钥，将跳过 {skippedSecrets} 项，连接时需重新输入。</p>}
          {plan.skippedSections.length > 0 && (
            <p className="bk-muted">以下内容由更新版本的 EverShell 导出，将跳过：{plan.skippedSections.join('、')}。</p>
          )}
          {plan.conflicts.length > 0 && (
            <div className="bk-box">
              <div className="bk-box__list">
                {plan.conflicts.length} 项与本机不同：{plan.conflicts.map((c) => c.label).join('、')}
              </div>
              <div className="bk-box__choices" role="radiogroup" aria-label="与本机不同的项">
                <label className="check">
                  <input type="radio" name="bk-choice" checked={choice === 'local'} onChange={() => setChoice('local')} />
                  保留本机的
                </label>
                <label className="check">
                  <input type="radio" name="bk-choice" checked={choice === 'backup'} onChange={() => setChoice('backup')} />
                  使用备份中的
                </label>
              </div>
            </div>
          )}
          {plan.startupCommands.length > 0 && (
            <div className="bk-box">
              <span>以下连接设有启动命令，连接后将自动执行：</span>
              <dl className="bk-commands">
                {plan.startupCommands.map((c, i) => (
                  <div key={i} style={{ display: 'contents' }}>
                    <dt title={c.name}>{c.name}</dt>
                    <dd className="mono">{c.command}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {isSyncEnabled() && <p className="bk-muted">云同步已开启，导入的内容将同步到其他设备。</p>}
        </div>
        <div className="bk-actions">
          <button type="button" className="btn" disabled={!!busy} onClick={back}>
            上一步
          </button>
          <span role="alert" className="bk-error bk-actions__left">
            {busy === 'importing' ? <span className="bk-muted">正在导入…</span> : error}
          </span>
          <button type="button" className="btn" disabled={!!busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary bk-actions__main" disabled={!!busy} onClick={() => void runImport(plan)}>
            导入
          </button>
        </div>
      </>
    );
  }

  const pickFile = platform.pickFile;
  return (
    <form onSubmit={decrypt}>
      <div className="bk-body">
        {steps}
        <div className="bk-form">
          <span className="bk-form__label">备份文件</span>
          <div className="bk-file">
            <input className="field mono" readOnly value={file?.name ?? ''} placeholder={`选择 ${BACKUP_EXT} 文件`} aria-label="备份文件" tabIndex={-1} />
            <button
              type="button"
              className="btn"
              disabled={!!busy}
              onClick={() => (pickFile ? void pickWithPlatform(() => pickFile()) : fileInput.current?.click())}
            >
              选择…
            </button>
            <input
              ref={fileInput}
              type="file"
              className="sr-only"
              tabIndex={-1}
              accept={BACKUP_EXT}
              onChange={(e) => {
                const list = e.target.files;
                void pickFromBrowser(list).finally(() => {
                  e.target.value = '';
                });
              }}
            />
          </div>
          <label className="bk-form__label" htmlFor="bk-import-pass">
            口令
          </label>
          <input
            id="bk-import-pass"
            className="field"
            type="password"
            value={pass}
            placeholder="导出时设置的口令"
            autoComplete="off"
            spellCheck={false}
            disabled={busy === 'decrypting'}
            onChange={(e) => setPass(e.target.value)}
          />
        </div>
        {busy === 'decrypting' && (
          <div className="bk-busy" aria-live="polite">
            <SpinnerIcon size={14} className="bk-spin" />
            正在解密…
          </div>
        )}
        {busy === 'reading' && <p className="bk-muted">正在读取…</p>}
      </div>
      <div className="bk-actions">
        <span role="alert" className="bk-error bk-actions__left">
          {error}
        </span>
        <button type="button" className="btn" disabled={busy === 'decrypting'} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn btn-primary bk-actions__main" disabled={!file || !pass || !!busy}>
          下一步
        </button>
      </div>
    </form>
  );
}
