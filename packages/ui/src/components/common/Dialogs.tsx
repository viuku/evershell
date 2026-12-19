import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AiConfirmRequest } from '../../core/ai-channel';
import { serverTextBlock } from '../../core/keyboard-interactive';
import { hostKeyTypes, uniqueFingerprints, type AskableHostKeyProblem, type HostKeyDecision } from '../../core/known-hosts';
import { legacyQuestionText, type LegacyDecision, type LegacyQuestion } from '../../core/legacy-algorithms';
import { rdpCertText, type RdpCertDecision, type RdpCertQuestion, type RdpLoginAnswer, type RdpLoginQuestion } from '../../core/rdp/controller';
import type { KeyboardInteractiveRequest, LocalTextFile } from '../../types';
import { CautionIcon } from './Icons';
import { WindowsLoginDialog } from './WindowsLoginDialog';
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

/** 二次验证（键盘交互认证）：服务器要求输入的信息（docs/specs/keyboard-interactive.md） */
export interface KeyboardInteractiveOptions {
  /** 用户名@主机，写在第一行 */
  where: string;
  /** 服务器给的提问，已清理过控制字符（core/keyboard-interactive.ts 的 cleanRequest） */
  request: KeyboardInteractiveRequest;
  /** 中止时弹框关掉、算作取消：这次连接已经结束（超时、出错、标签关掉） */
  signal?: AbortSignal;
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
  /** 远程桌面证书没通过校验时的「安全警告」，同主机密钥：第一次连接给接受并保存 / 仅本次接受，证书变了只给更新 */
  rdpCert(question: RdpCertQuestion): Promise<RdpCertDecision>;
  /** 远程桌面的用户名或密码不对时重新填写；取消返回 null */
  rdpLogin(question: RdpLoginQuestion): Promise<RdpLoginAnswer | null>;
  /** 服务器只支持旧加密算法时的「安全警告」（docs/specs/legacy-algorithms.md）：允许并保存 / 仅本次允许，快速连接没有保存 */
  legacyAlgorithms(question: LegacyQuestion): Promise<LegacyDecision>;
  /** 二次验证：服务器问几项就几个输入框，返回每项的回答；取消、signal 中止返回 null。回答不保存 */
  keyboardInteractive(opts: KeyboardInteractiveOptions): Promise<string[] | null>;
  /** AI 接入的首次确认（docs/specs/ai-channel.md）：返回是否允许；signal 中止时弹框拿掉、算拒绝 */
  aiConfirm(request: AiConfirmRequest, signal?: AbortSignal): Promise<boolean>;
}

type PendingBody =
  | { kind: 'prompt'; opts: PromptOptions; resolve(v: string | null): void }
  | { kind: 'confirm'; opts: ConfirmOptions; resolve(v: boolean): void }
  | { kind: 'choose'; opts: ChooseOptions; resolve(v: string): void }
  | { kind: 'password'; opts: PasswordOptions; resolve(v: PasswordResult | null): void }
  | { kind: 'key'; opts: KeyOptions; resolve(v: KeyResult | null): void }
  | { kind: 'alert'; title: string; message: string; resolve(): void }
  | { kind: 'hostKey'; problem: AskableHostKeyProblem; resolve(v: HostKeyDecision): void }
  | { kind: 'rdpCert'; question: RdpCertQuestion; resolve(v: RdpCertDecision): void }
  | { kind: 'rdpLogin'; question: RdpLoginQuestion; resolve(v: RdpLoginAnswer | null): void }
  | { kind: 'legacy'; question: LegacyQuestion; resolve(v: LegacyDecision): void }
  | { kind: 'verify'; opts: KeyboardInteractiveOptions; resolve(v: string[] | null): void }
  | { kind: 'aiConfirm'; request: AiConfirmRequest; resolve(v: boolean): void };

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
    return id;
  }, []);
  const drop = useCallback((id: number) => setQueue((q) => q.filter((p) => p.id !== id)), []);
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
      rdpCert: (question) => new Promise((resolve) => push({ kind: 'rdpCert', question, resolve })),
      rdpLogin: (question) => new Promise((resolve) => push({ kind: 'rdpLogin', question, resolve })),
      legacyAlgorithms: (question) => new Promise((resolve) => push({ kind: 'legacy', question, resolve })),
      keyboardInteractive: (opts) =>
        new Promise((resolve) => {
          const { signal } = opts;
          if (signal?.aborted) return resolve(null);
          let settled = false;
          const settle = (v: string[] | null) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(v);
          };
          // 连接已经结束：弹框（不管排在第几个）拿掉，算取消
          const onAbort = () => {
            drop(id);
            settle(null);
          };
          const id = push({ kind: 'verify', opts, resolve: settle });
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      aiConfirm: (request, signal) =>
        new Promise((resolve) => {
          if (signal?.aborted) return resolve(false);
          let settled = false;
          const settle = (v: boolean) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(v);
          };
          // 这次确认作废（总开关关了）：弹框拿掉，算拒绝
          const onAbort = () => {
            drop(id);
            settle(false);
          };
          const id = push({ kind: 'aiConfirm', request, resolve: settle });
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
    }),
    [push, drop],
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
      {current?.kind === 'rdpCert' && <RdpCertDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'rdpLogin' && <RdpLoginDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'legacy' && <LegacyAlgorithmsDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'verify' && <VerifyDialog key={current.id} pending={current} done={pop} />}
      {current?.kind === 'aiConfirm' && <AiConfirmDialog key={current.id} pending={current} done={pop} />}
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

/** 远程桌面证书的「安全警告」（设计稿 Cert）：样式、默认按钮同主机密钥，文字见 core/rdp/controller.ts 的 rdpCertText */
function RdpCertDialog({ pending, done }: { pending: Extract<Pending, { kind: 'rdpCert' }>; done(): void }) {
  const { question } = pending;
  const finish = (decision: RdpCertDecision) => {
    pending.resolve(decision);
    done();
  };
  const text = rdpCertText(question);
  const changed = question.check === 'changed';
  return (
    <Modal title={text.title} onClose={() => finish('cancel')} width={changed ? 520 : 460} tone="sheet">
      <div className="dialog-body">
        <div className="hostkey">
          <CautionIcon className="hostkey__icon" danger={changed} />
          <div className="hostkey__text">
            {text.lines.map((line, i) => (
              <p key={line} className={changed && i === 0 ? 'hostkey__alarm' : undefined}>
                {line}
              </p>
            ))}
            {question.subject && <p className="muted">证书颁发给：{question.subject}</p>}
            <p>
              {changed ? '新证书指纹：' : '证书指纹：'}
              <span className="hostkey__fp">{question.fingerprint}</span>
            </p>
          </div>
        </div>
        {/* 默认按钮是「取消」：回车不会误放行 */}
        <div className="dialog-actions">
          {text.choices.map((c) =>
            c.decision === 'cancel' ? (
              <button key={c.decision} type="button" className="btn hostkey__default" data-autofocus onClick={() => finish('cancel')}>
                {c.label}
              </button>
            ) : (
              <button key={c.decision} type="button" className="btn" onClick={() => finish(c.decision)}>
                {c.label}
              </button>
            ),
          )}
        </div>
      </div>
    </Modal>
  );
}

/** 服务器只支持旧加密算法（docs/specs/legacy-algorithms.md）：样式、默认按钮同主机密钥，文字见 core/legacy-algorithms.ts */
function LegacyAlgorithmsDialog({ pending, done }: { pending: Extract<Pending, { kind: 'legacy' }>; done(): void }) {
  const { question } = pending;
  const finish = (decision: LegacyDecision) => {
    pending.resolve(decision);
    done();
  };
  const text = legacyQuestionText(question);
  return (
    <Modal title="安全警告" onClose={() => finish('cancel')} width={460} tone="sheet">
      <div className="dialog-body">
        <div className="hostkey">
          <CautionIcon className="hostkey__icon" />
          <div className="hostkey__text">
            <p>{text.intro}</p>
            <p>{text.ask}</p>
            <p>
              {text.offeredLabel}
              <span className="hostkey__fp mono">{question.offered.join('、')}</span>
            </p>
          </div>
        </div>
        {/* 默认按钮是「取消」：回车不会误放行 */}
        <div className="dialog-actions">
          <button type="button" className="btn hostkey__default" data-autofocus onClick={() => finish('cancel')}>
            取消
          </button>
          {question.canSave && (
            <button type="button" className="btn" onClick={() => finish('save')}>
              允许并保存
            </button>
          )}
          <button type="button" className="btn" onClick={() => finish('once')}>
            仅本次允许
          </button>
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

/** 远程桌面用户名或密码不对时重新填写（所有者 2026-12-17 选的方案 A）；框和高性能模式的「验证 Windows 账户」共用 */
function RdpLoginDialog({ pending, done }: { pending: Extract<Pending, { kind: 'rdpLogin' }>; done(): void }) {
  const { question } = pending;
  const finish = (v: RdpLoginAnswer | null) => {
    pending.resolve(v);
    done();
  };
  return (
    <WindowsLoginDialog
      name={question.name}
      user={question.user}
      canRemember={question.canRemember}
      message="用户名或密码不正确，请重新输入"
      error
      rememberLabel="登录成功后记住"
      note="使用 Microsoft 账户时，请输入账户密码，不能使用 PIN 码。多次输错可能导致账户暂时锁定。"
      submitText="连接"
      onSubmit={finish}
      onCancel={() => finish(null)}
    />
  );
}

/**
 * 二次验证（所有者批准的设计稿）：样式同密码框。服务器给的文字放进灰底等宽的框里，只当纯文本显示；
 * 每个提示一个输入框，回显的显示明文、不回显的显示圆点；两项以上时每个输入框上面标出对应的提示
 */
function VerifyDialog({ pending, done }: { pending: Extract<Pending, { kind: 'verify' }>; done(): void }) {
  const { where, request } = pending.opts;
  const [answers, setAnswers] = useState<string[]>(() => request.prompts.map(() => ''));
  const finish = (v: string[] | null) => {
    pending.resolve(v);
    done();
  };
  const text = serverTextBlock(request);
  const many = request.prompts.length > 1;
  return (
    <Modal title="二次验证" onClose={() => finish(null)} width={400} tone="sheet">
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          finish(answers);
        }}
      >
        <p className="dialog-message">服务器 {where} 要求输入以下信息：</p>
        {text && <pre className="dialog-detail mono verify__server">{text}</pre>}
        {request.prompts.map((p, i) => {
          const label = p.prompt.trim() || `第 ${i + 1} 项`;
          return (
            <Fragment key={i}>
              {many && (
                <label htmlFor={`dlg-verify-${i}`} className="mono verify__label">
                  {label}
                </label>
              )}
              <input
                id={`dlg-verify-${i}`}
                className="field"
                type={p.echo ? 'text' : 'password'}
                value={answers[i] ?? ''}
                aria-label={many ? undefined : label}
                autoComplete="one-time-code"
                spellCheck={false}
                onChange={(e) => {
                  const value = e.target.value;
                  setAnswers((a) => a.map((v, j) => (j === i ? value : v)));
                }}
              />
            </Fragment>
          );
        })}
        <p className="dialog-message muted verify__note">以上提示由服务器提供。验证码不会保存。</p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => finish(null)}>
            取消
          </button>
          <button type="submit" className="btn btn-primary">
            确定
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * AI 接入的首次确认（设计稿第 3 节）。焦点落在「拒绝」上；按钮不放在表单里，回车只会按下有焦点的按钮，
 * 不会点到「允许」。Esc、关闭按钮算拒绝。客户端名是对方自报的，只当纯文本显示
 */
function AiConfirmDialog({ pending, done }: { pending: Extract<Pending, { kind: 'aiConfirm' }>; done(): void }) {
  const { client, server } = pending.request;
  const finish = (v: boolean) => {
    pending.resolve(v);
    done();
  };
  return (
    <Modal title="允许 AI 使用该服务器" onClose={() => finish(false)} width={420} tone="sheet" className="ai-confirm-modal">
      <div className="dialog-body ai-confirm">
        <p className="dialog-message">AI 客户端「{client}」请求使用以下服务器：</p>
        <div className="ai-confirm__server">
          <strong className="ai-confirm__name">{server.name}</strong>
          <span className="mono ai-confirm__where">{`${server.user}@${server.host}:${server.port}`}</span>
        </div>
        <p className="dialog-message">允许后，AI 可在该服务器上执行命令、读写文件，但无法获取密码和私钥。操作将显示在带「AI」标志的标签页中。</p>
        <p className="dialog-message muted ai-confirm__note">EverShell 本次运行期间不再就该服务器询问。</p>
        <div className="dialog-actions">
          <button type="button" className="btn" data-autofocus onClick={() => finish(false)}>
            拒绝
          </button>
          <button type="button" className="btn btn-primary" onClick={() => finish(true)}>
            允许
          </button>
        </div>
      </div>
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
