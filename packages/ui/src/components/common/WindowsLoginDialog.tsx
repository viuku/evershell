import { useEffect, useRef, useState } from 'react';
import { Modal } from './Modal';

export interface WindowsLoginAnswer {
  user: string;
  password: string;
  remember: boolean;
}

interface Props {
  /** 标题里的计算机名：「登录 office-pc」 */
  name: string;
  /** 预填的用户名，可以改 */
  user: string;
  /** 能不能勾「记住」 */
  canRemember: boolean;
  /** 最上面一行：报错时红字（error），否则是普通说明 */
  message: string;
  error: boolean;
  /** 「记住」那个勾选框的字 */
  rememberLabel: string;
  /** 下面的灰字说明（Microsoft 账户的提示） */
  note: string;
  submitText: string;
  onSubmit(answer: WindowsLoginAnswer): void;
  onCancel(): void;
}

/**
 * 输入 Windows 用户名和密码的框（所有者 2026-12-17 选的方案 A）：标准模式「登录 PC」和高性能模式的「验证 Windows 账户」
 * （设计稿 8.3a）共用。多半是密码错，打开时焦点在密码上；用户名可以改，勾了记住的由调用方在成功后保存
 */
export function WindowsLoginDialog(props: Props) {
  const [user, setUser] = useState(props.user);
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(props.canRemember);
  const [problem, setProblem] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  // Modal 打开时聚焦第一个输入框（用户名），它的 effect 先跑，有预填的用户名时再挪到密码
  const [prefilled] = useState(props.user !== '');
  useEffect(() => {
    if (prefilled) passwordRef.current?.focus();
  }, [prefilled]);
  const shown = problem ?? props.message;
  const isError = problem !== null || props.error;
  return (
    <Modal title={`登录 ${props.name}`} onClose={props.onCancel} width={380} tone="sheet">
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (!user.trim()) return setProblem('请填写用户名');
          if (!password) return setProblem('请填写密码');
          props.onSubmit({ user: user.trim(), password, remember });
        }}
      >
        <p className={isError ? 'dialog-message dialog-error' : 'dialog-message'} role={isError ? 'alert' : undefined}>
          {shown}
        </p>
        <div className="dialog-login">
          <label htmlFor="dlg-login-user">用户名</label>
          <input id="dlg-login-user" className="field" value={user} autoComplete="off" spellCheck={false} onChange={(e) => setUser(e.target.value)} />
          <label htmlFor="dlg-login-password">密码</label>
          <input
            ref={passwordRef}
            id="dlg-login-password"
            className="field"
            type="password"
            value={password}
            autoComplete="off"
            onChange={(e) => setPassword(e.target.value)}
          />
          {props.canRemember && (
            <label className="check dialog-login__remember">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              {props.rememberLabel}
            </label>
          )}
        </div>
        <p className="dialog-message muted">{props.note}</p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={props.onCancel}>
            取消
          </button>
          <button type="submit" className="btn btn-primary">
            {props.submitText}
          </button>
        </div>
      </form>
    </Modal>
  );
}
