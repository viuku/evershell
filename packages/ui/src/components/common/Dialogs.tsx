import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { hostKeyTypes, uniqueFingerprints, type AskableHostKeyProblem, type HostKeyDecision } from '../../core/known-hosts';
import type { LocalTextFile } from '../../types';
import { CautionIcon } from './Icons';
import { Modal } from './Modal';

// 全局的小对话框：输入一个值、确认、问密码。用 Promise 包起来，调用处写成同步流程。

export interface PromptOptions {
  title: string;
  label?: string;
  initial?: string;
  placeholder?: string;
  okText?: string;
  /** 返回错误文案则不关闭 */
  validate?(value: string): string | null;
}

export interface ConfirmOptions {
  title: string;
  message: string;
  /** 正文下面等宽显示的一段，比如将要在服务器上执行的命令 */
  detail?: string;
  okText?: string;
  danger?: boolean;
}

export interface ChooseOptions {
  title: string;
  message: string;
  /** 从左到右排；最右边那个是默认按钮（回车） */
  actions: { id: string; label: string; tone?: 'primary' | 'danger' }[];
  /** 按 Esc、点关闭时算选了哪个 */
  cancel: string;
  /** 这个按钮单独放在最左边（比如“不保存”） */
  aside?: string;
}

export interface PasswordOptions {
  title: string;
  message: string;
  /** 是否显示“记住密码” */
  canRemember: boolean;
}

export interface PasswordResult {
  password: string;
  remember: boolean;
}

export interface KeyOptions {
  title: string;
  message: string;
  canRemember: boolean;
}

export interface KeyResult {
  privateKey: string;
  passphrase: string;
  remember: boolean;
  /** 选的文件名；粘贴的为 null。记住时用来给私钥库里的这把起名 */
  fileName: string | null;
}

interface DialogsApi {
  prompt(opts: PromptOptions): Promise<string | null>;
  confirm(opts: ConfirmOptions): Promise<boolean>;
  /** 两个以上选项，返回选中的 id，比如“保存 / 不保存 / 取消” */
  choose(opts: ChooseOptions): Promise<string>;
  askPassword(opts: PasswordOptions): Promise<PasswordResult | null>;
  /** 让用户选私钥文件（或粘贴），连接时没有保存的私钥用 */
  askPrivateKey(opts: KeyOptions): Promise<KeyResult | null>;
  /** 只是告知，一个“确定”按钮 */
  alert(title: string, message: string): Promise<void>;
  /** 主机密钥没通过校验时的“安全警告”，照 FinalShell：第一次连接给接受并保存 / 仅本次接受，密钥变了只给更新 */
  hostKey(problem: AskableHostKeyProblem): Promise<HostKeyDecision>;
}

type PendingBody =
  | { kind: 'prompt'; opts: PromptOptions; resolve(v: string | null): void }
  | { kind: 'confirm'; opts: ConfirmOptions; resolve(v: boolean): void }
  | { kind: 'choose'; opts: ChooseOptions; resolve(v: string): void }
  | { kind: 'password'; opts: PasswordOptions; resolve(v: PasswordResult | null): void }
  | { kind: 'key'; opts: KeyOptions; resolve(v: KeyResult | null): void }
  | { kind: 'alert'; title: string; message: string; resolve(): void }
  | { kind: 'hostKey'; problem: AskableHostKeyProblem; resolve(v: HostKeyDecision): void };

/** id 是排队时发的编号，当对话框的 key：后面又排进来一个时，眼前这个不会被重建、清空已输入的内容 */
type Pending = PendingBody & { id: number };

const Ctx = createContext<DialogsApi | null>(null);

export function useDialogs(): DialogsApi {
  const api = useContext(Ctx);
  if (!api) throw new Error('useDialogs 必须在 DialogsProvider 里使用');
  return api;
}

/** pickKeyFile：问私钥时“选择…”由后端弹框读文件，见 KeyPicker */
export function DialogsProvider({
  children,
  pickKeyFile,
}: {
  children: ReactNode;
  pickKeyFile?: () => Promise<LocalTextFile | null>;
}) {
  const [queue, setQueue] = useState<Pending[]>([]);
  const seq = useRef(0);
  const push = useCallback((p: PendingBody) => {
    const id = ++seq.current;
    setQueue((q) => [...q, { ...p, id }]);
  }, []);
  const pop = useCallback(() => setQueue((q) => q.slice(1)), []);

  const api = useMemo<DialogsApi>(
    () => ({
      prompt: (opts) => new Promise((resolve) => push({ kind: 'prompt', opts, resolve })),
      confirm: (opts) => new Promise((resolve) => push({ kind: 'confirm', opts, resolve })),
      choose: (opts) => new Promise((resolve) => push({ kind: 'choose', opts, resolve })),
      askPassword: (opts) => new Promise((resolve) => push({ kind: 'password', opts, resolve })),
      askPrivateKey: (opts) => new Promise((resolve) => push({ kind: 'key', opts, resolve })),
      alert: (title, message) => new Promise((resolve) => push({ kind: 'alert', title, message, resolve })),
      hostKey: (problem) => new Promise((resolve) => push({ kind: 'hostKey', problem, resolve })),
    }),
    [push],
  );

  const current = queue[0];
  return (
    <Ctx.Provider value={api}>
      {children}
      {current?.kind === 'prompt' && <PromptDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'confirm' && <ConfirmDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'choose' && <ChooseDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'password' && <PasswordDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'key' && <KeyDialog key={current.id} pending={current} done={pop} pickFile={pickKeyFile} />}
      {current?.kind === 'alert' && <AlertDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'hostKey' && <HostKeyDialog key={current.id} pending={current} done={pop} />}
    </Ctx.Provider>
  );
}

function PromptDialog({ pending, done }: { pending: Extract<Pending, { kind: 'prompt' }>; done(): void }) {
  const { opts } = pending;
  const [value, setValue] = useState(opts.initial ?? '');
  const [error, setError] = useState<string | null>(null);
  const cancel = () => {
    pending.resolve(null);
    done();
  };
  const ok = () => {
    const err = opts.validate?.(value) ?? null;
    if (err) {
      setError(err);
      return;
    }
    pending.resolve(value);
    done();
  };
  return (
    <Modal title={opts.title} onClose={cancel} width={380} tone="sheet">
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          ok();
        }}
      >
        {opts.label && <label htmlFor="dlg-prompt">{opts.label}</label>}
        <input
          id="dlg-prompt"
          className="field"
          value={value}
          placeholder={opts.placeholder}
          autoComplete="off"
          spellCheck={false}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        {error && (
          <span role="alert" className="dialog-error">
            {error}
          </span>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            取消
          </button>
          <button type="submit" className="btn btn-primary">
            {opts.okText ?? '确定'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ConfirmDialog({ pending, done }: { pending: Extract<Pending, { kind: 'confirm' }>; done(): void }) {
  const { opts } = pending;
  const finish = (v: boolean) => {
    pending.resolve(v);
    done();
  };
  return (
    <Modal title={opts.title} onClose={() => finish(false)} width={380} tone="sheet">
      <div className="dialog-body">
        <p className="dialog-message">{opts.message}</p>
        {opts.detail && <pre className="dialog-detail mono">{opts.detail}</pre>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => finish(false)}>
            取消
          </button>
          <button
            type="button"
            className={`btn ${opts.danger ? 'btn-danger' : 'btn-primary'}`}
            data-autofocus
            onClick={() => finish(true)}
          >
            {opts.okText ?? '确定'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ChooseDialog({ pending, done }: { pending: Extract<Pending, { kind: 'choose' }>; done(): void }) {
  const { opts } = pending;
  const finish = (id: string) => {
    pending.resolve(id);
    done();
  };
  const last = opts.actions[opts.actions.length - 1];
  return (
    <Modal title={opts.title} onClose={() => finish(opts.cancel)} width={400} tone="sheet">
      <div className="dialog-body">
        <p className="dialog-message">{opts.message}</p>
        <div className="dialog-actions">
          {opts.actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className={`btn${a.tone === 'danger' ? ' btn-danger' : a.tone === 'primary' ? ' btn-primary' : ''}`}
              style={a.id === opts.aside ? { marginRight: 'auto' } : undefined}
              data-autofocus={a === last ? true : undefined}
              onClick={() => finish(a.id)}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

function AlertDialog({ pending, done }: { pending: Extract<Pending, { kind: 'alert' }>; done(): void }) {
  const finish = () => {
    pending.resolve();
    done();
  };
  return (
    <Modal title={pending.title} onClose={finish} width={380} tone="sheet">
      <div className="dialog-body">
        <p className="dialog-message">{pending.message}</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" data-autofocus onClick={finish}>
            确定
          </button>
        </div>
      </div>
    </Modal>
  );
}

function HostKeyDialog({ pending, done }: { pending: Extract<Pending, { kind: 'hostKey' }>; done(): void }) {
  const { problem } = pending;
  const finish = (decision: HostKeyDecision) => {
    pending.resolve(decision);
    done();
  };
  const where = problem.port === 22 ? problem.host : `${problem.host}:${problem.port}`;
  const changed = problem.kind === 'changed';
  // 没记过这种类型、却记过别的类型：冒充者可能故意换一种类型来躲过“密钥已改变”，按同样的警告处理
  const retyped = problem.kind === 'unknown' && problem.otherTypes.length > 0;
  const recorded = problem.kind === 'changed' ? problem.recorded : problem.otherTypes;
  const old = uniqueFingerprints(recorded);
  return (
    <Modal title="安全警告" onClose={() => finish('cancel')} width={changed || retyped ? 520 : 460} tone="sheet">
      <div className="dialog-body">
        <div className="hostkey">
          <CautionIcon className="hostkey__icon" danger={changed || retyped} />
          {changed ? (
            <div className="hostkey__text">
              <p className="hostkey__alarm">主机 {where} 的密钥已改变，该连接可能遭到劫持。</p>
              <p>如无法确认原因，建议取消连接。</p>
              <p className="muted">
                原密钥指纹：
                {old.map((fp) => (
                  <span key={fp} className="hostkey__fp">
                    {fp}
                  </span>
                ))}
              </p>
              <p>
                当前密钥指纹：<span className="hostkey__fp">{problem.key.fingerprint}</span>
              </p>
            </div>
          ) : retyped ? (
            <div className="hostkey__text">
              <p className="hostkey__alarm">主机 {where} 出示的密钥类型与记录不符。</p>
              <p>
                该主机此前记录的是 {hostKeyTypes(recorded).join('、')} 类型的密钥，本次出示的是 {problem.key.algorithm}{' '}
                类型的密钥。可能有人冒充该服务器，也可能是服务器更换了密钥。如无法确认原因，建议取消连接。
              </p>
              <p className="muted">
                原密钥指纹：
                {old.map((fp) => (
                  <span key={fp} className="hostkey__fp">
                    {fp}
                  </span>
                ))}
              </p>
              <p>
                当前密钥指纹：<span className="hostkey__fp">{problem.key.fingerprint}</span>
              </p>
            </div>
          ) : (
            <div className="hostkey__text">
              <p>主机 {where} 的密钥尚未记录。</p>
              <p>是否接受该密钥？</p>
              <p>
                主机密钥指纹：<span className="hostkey__fp">{problem.key.fingerprint}</span>
              </p>
            </div>
          )}
        </div>
        {/* 默认按钮是「取消」：回车不会误放行 */}
        <div className="dialog-actions">
          <button type="button" className="btn hostkey__default" data-autofocus onClick={() => finish('cancel')}>
            取消
          </button>
          {changed ? (
            <button type="button" className="btn" onClick={() => finish('update')}>
              已核实，更新密钥
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => finish('trust')}>
                接受并保存
              </button>
              <button type="button" className="btn" onClick={() => finish('once')}>
                仅本次接受
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function PasswordDialog({ pending, done }: { pending: Extract<Pending, { kind: 'password' }>; done(): void }) {
  const { opts } = pending;
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const cancel = () => {
    pending.resolve(null);
    done();
  };
  return (
    <Modal title={opts.title} onClose={cancel} width={380} tone="sheet">
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          pending.resolve({ password, remember });
          done();
        }}
      >
        <p className="dialog-message">{opts.message}</p>
        <label htmlFor="dlg-password">密码</label>
        <input
          id="dlg-password"
          className="field"
          type="password"
          value={password}
          autoComplete="current-password"
          onChange={(e) => setPassword(e.target.value)}
        />
        {opts.canRemember && (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            记住密码
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            取消
          </button>
          <button type="submit" className="btn btn-primary">
            连接
          </button>
        </div>
      </form>
    </Modal>
  );
}

function KeyDialog({
  pending,
  done,
  pickFile,
}: {
  pending: Extract<Pending, { kind: 'key' }>;
  done(): void;
  pickFile?: () => Promise<LocalTextFile | null>;
}) {
  const { opts } = pending;
  const [privateKey, setPrivateKey] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [remember, setRemember] = useState(false);
  const cancel = () => {
    pending.resolve(null);
    done();
  };
  return (
    <Modal title={opts.title} onClose={cancel} width={420} tone="sheet">
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (!privateKey.trim()) return;
          pending.resolve({ privateKey, passphrase, remember, fileName });
          done();
        }}
      >
        <p className="dialog-message">{opts.message}</p>
        <KeyPicker
          value={privateKey}
          fileName={fileName}
          pickFile={pickFile}
          onChange={(key, name) => {
            setPrivateKey(key);
            setFileName(name);
          }}
        />
        <label htmlFor="dlg-passphrase">私钥口令（如无请留空）</label>
        <input
          id="dlg-passphrase"
          className="field"
          type="password"
          value={passphrase}
          autoComplete="off"
          onChange={(e) => setPassphrase(e.target.value)}
        />
        {opts.canRemember && (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            记住私钥
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={!privateKey.trim()}>
            连接
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * 私钥选择：选文件读入，或直接粘贴 PEM。
 * 有 pickFile（桌面端）就由后端弹框、读文件，否则用网页的选文件框（读不了云盘里“仅在线”的文件，见 SshBackend.pickPrivateKeyFile）
 */
export function KeyPicker({
  value,
  fileName,
  pickFile,
  onChange,
}: {
  value: string;
  fileName: string | null;
  pickFile?: () => Promise<LocalTextFile | null>;
  onChange(privateKey: string, fileName: string | null): void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const take = (file: LocalTextFile | null) => {
    if (!file) return;
    setError(null);
    onChange(file.text, file.name);
  };
  const pickWithBackend = (pick: () => Promise<LocalTextFile | null>) => {
    setPicking(true);
    pick()
      .then(take, (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setPicking(false));
  };
  const pickWithInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // 读失败时得说一声，不然看起来就是选了没反应
    try {
      take({ name: file.name, text: await file.text() });
    } catch {
      setError(`无法读取「${file.name}」。如文件存放在云盘中，请先下载到本机再选择`);
    }
  };
  return (
    <div className="keypick">
      <div className="keypick__row">
        <span className={`field keypick__name${fileName || value ? '' : ' muted'}`}>
          {fileName ?? (value ? '已粘贴私钥' : '未选择')}
        </span>
        {pickFile ? (
          <button type="button" className="btn" disabled={picking} onClick={() => pickWithBackend(pickFile)}>
            选择…
          </button>
        ) : (
          <label className="btn">
            选择…
            <input type="file" className="sr-only" tabIndex={-1} onChange={(e) => void pickWithInput(e)} />
          </label>
        )}
      </div>
      {error && (
        <span role="alert" className="dialog-error">
          {error}
        </span>
      )}
      <textarea
        className="field mono keypick__text"
        rows={3}
        value={value}
        placeholder="或在此处粘贴 PEM 格式的私钥"
        spellCheck={false}
        onChange={(e) => {
          setError(null);
          onChange(e.target.value, null);
        }}
      />
    </div>
  );
}
