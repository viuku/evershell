import { useEffect, useState } from 'react';
import { secretKeys } from '../../core/connect';
import {
  rdpFormFor,
  rdpSizeLabel,
  rdpSizeOptions,
  saveRdpConnection,
  validateRdpForm,
  type ConnectionTarget,
  type RdpForm,
} from '../../core/connection-form';
import { folderOptions, HOSTS_READ_ONLY_HINT, hostsStore, type RdpOptions } from '../../core/hosts-store';
import { rdpCmdKeyText } from '../../core/platform';
import { useStore } from '../../core/store';
import type { SshBackend } from '../../types';
import { Modal } from '../common/Modal';
import { Segmented } from '../common/Segmented';

type Page = 'general' | 'display';

interface Props {
  backend: SshBackend;
  target: ConnectionTarget;
  onClose(): void;
  onSaved(id: string): void;
}

const sizeValue = (s: { width: number; height: number }) => `${s.width}x${s.height}`;

/**
 * 新建 / 编辑远程桌面连接（设计稿 NewConn）。「常规」页和 SSH 的常规页同一个样子，认证只有用户名、密码，多一个「域」；
 * 「显示与设备」页是远程桌面独有的设置，都有默认值。
 * 没有「测试连接」：测试远程桌面要完整登录一次，同一个 Windows 账号正连着的话会被挤下线
 */
export function RdpConnectionDialog({ backend, target, onClose, onSaved }: Props) {
  const data = useStore(hostsStore);
  const [page, setPage] = useState<Page>('general');
  const [form, setForm] = useState<RdpForm>(() => rdpFormFor(target));
  const [error, setError] = useState<string | null>(null);
  const [savedPassword, setSavedPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const secrets = backend.secrets;
  const editing = target.mode === 'edit' ? target.server : null;
  const cmdKey = rdpCmdKeyText();

  // 编辑时看看保险箱里有没有已保存的密码：有就在密码框里显示圆点占位
  useEffect(() => {
    if (!editing || !secrets.available) return;
    secrets
      .get(secretKeys.password(editing.id))
      .then((v) => setSavedPassword(v !== null))
      .catch(() => {});
  }, [editing, secrets]);

  const patch = (p: Partial<RdpForm>) => {
    setForm((f) => ({ ...f, ...p }));
    setError(null);
  };
  const patchRdp = (p: Partial<RdpOptions>) => {
    setForm((f) => ({ ...f, rdp: { ...f.rdp, ...p } }));
    setError(null);
  };

  const save = async () => {
    if (hostsStore.readOnly) {
      setError(`无法保存：${HOSTS_READ_ONLY_HINT}`);
      return;
    }
    const err = validateRdpForm(form);
    if (err) {
      // 要填的都在「常规」页
      setPage('general');
      setError(err);
      return;
    }
    setSaving(true);
    let id: string;
    try {
      id = await saveRdpConnection(form, editing, secrets);
    } catch (e) {
      setSaving(false);
      setError(`保存失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    onSaved(id);
    onClose();
  };

  const title = editing ? `编辑远程桌面连接 · ${editing.name}` : '新建远程桌面连接';
  const pageClass = (p: Page) => (p === page ? 'edit__page' : 'edit__page edit__page--off');

  return (
    <Modal title={title} onClose={onClose} width={470} tone="sheet" className="edit">
      <div className="edit__tabs">
        <Segmented<Page>
          ariaLabel="设置分类"
          size="small"
          value={page}
          onChange={setPage}
          options={[
            { id: 'general', label: '常规' },
            { id: 'display', label: '显示与设备' },
          ]}
        />
      </div>

      {/* 两页都渲染、叠在同一格里，只显示当前页：切页签时弹窗大小、位置都不变 */}
      <div className="edit__body">
        <div className={pageClass('general')} role="tabpanel" aria-label="常规" inert={page !== 'general'}>
          <div className="form form--plain">
            <label htmlFor="r-name" className="lbl">
              名称
            </label>
            <input id="r-name" className="field" value={form.name} placeholder="例如：office-pc" autoComplete="off" onChange={(e) => patch({ name: e.target.value })} />
            <label htmlFor="r-group" className="lbl">
              位置
            </label>
            <select id="r-group" className="field edit__select" value={form.parentId} onChange={(e) => patch({ parentId: e.target.value })}>
              <option value="">根目录</option>
              {folderOptions(data).map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            <label htmlFor="r-host" className="lbl">
              主机
            </label>
            <div className="edit__hostRow">
              <input
                id="r-host"
                className="field mono edit__host"
                value={form.host}
                placeholder="IP 或域名"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => patch({ host: e.target.value })}
              />
              <label htmlFor="r-port">端口</label>
              <input id="r-port" className="field mono edit__port" value={form.port} inputMode="numeric" onChange={(e) => patch({ port: e.target.value })} />
            </div>
            <label htmlFor="r-note" className="lbl">
              备注
            </label>
            <textarea id="r-note" className="field" rows={3} value={form.note} placeholder="选填，可多行" onChange={(e) => patch({ note: e.target.value })} />
            <span className="edit__rule" />
            <label htmlFor="r-user" className="lbl">
              用户名
            </label>
            <input id="r-user" className="field edit__user" value={form.user} autoComplete="off" spellCheck={false} onChange={(e) => patch({ user: e.target.value })} />
            <label htmlFor="r-pass" className="lbl">
              密码
            </label>
            <div className="edit__stack">
              <input
                id="r-pass"
                className={`field edit__user${savedPassword ? ' edit__savedPass' : ''}`}
                type="password"
                value={form.password}
                placeholder={savedPassword ? '••••••••' : ''}
                autoComplete="new-password"
                onChange={(e) => patch({ password: e.target.value })}
              />
              {secrets.available ? (
                <label className="check muted">
                  <input type="checkbox" checked={form.remember} onChange={(e) => patch({ remember: e.target.checked })} />
                  记住密码
                </label>
              ) : (
                <span className="muted">网页端不保存密码，每次连接时询问</span>
              )}
            </div>
            <label htmlFor="r-domain" className="lbl">
              域
            </label>
            <div className="edit__stack">
              <input
                id="r-domain"
                className="field edit__user"
                value={form.rdp.domain}
                placeholder="选填"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="r-domain-hint"
                onChange={(e) => patchRdp({ domain: e.target.value })}
              />
              <span id="r-domain-hint" className="muted edit__hint">
                仅当计算机加入公司的域时填写，家用计算机留空即可
              </span>
            </div>
          </div>
        </div>

        <div className={pageClass('display')} role="tabpanel" aria-label="显示与设备" inert={page !== 'display'}>
          <div className="form form--plain">
            <span id="r-size" className="lbl">
              分辨率
            </span>
            <div className="edit__stack" role="radiogroup" aria-labelledby="r-size">
              <label className="check">
                <input type="radio" name="r-size" checked={form.rdp.size === 'window'} onChange={() => patchRdp({ size: 'window' })} />
                跟随窗口大小
              </label>
              <span className="muted edit__hint">远程分辨率随窗口大小调整，显示最清晰</span>
              <div className="edit__hostRow">
                <label className="check">
                  <input type="radio" name="r-size" checked={form.rdp.size === 'fixed'} onChange={() => patchRdp({ size: 'fixed' })} />
                  固定
                </label>
                <select
                  className="field edit__select edit__select--narrow"
                  aria-label="固定分辨率"
                  value={sizeValue(form.rdp)}
                  onChange={(e) => {
                    const [width, height] = e.target.value.split('x').map(Number);
                    // 选了尺寸就是要固定分辨率
                    patchRdp({ size: 'fixed', width, height });
                  }}
                >
                  {rdpSizeOptions(form.rdp).map((s) => (
                    <option key={sizeValue(s)} value={sizeValue(s)}>
                      {rdpSizeLabel(s)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <span className="edit__rule" />
            <span className="lbl">剪贴板</span>
            <div className="edit__stack">
              <label className="check">
                <input type="checkbox" checked={form.rdp.clipboard} onChange={(e) => patchRdp({ clipboard: e.target.checked })} />
                与本机共享文字
              </label>
              <span className="muted edit__hint">在本机复制的文字可粘贴到远程计算机中，反之亦然</span>
            </div>
            <label htmlFor="r-audio" className="lbl">
              声音
            </label>
            <select
              id="r-audio"
              className="field edit__select edit__select--narrow"
              value={form.rdp.audio}
              onChange={(e) => patchRdp({ audio: e.target.value as RdpOptions['audio'] })}
            >
              <option value="local">在本机播放</option>
              <option value="off">不播放</option>
            </select>
            <span className="lbl">键盘</span>
            <div className="edit__stack">
              {cmdKey && (
                <>
                  <label className="check">
                    <input type="checkbox" checked={form.rdp.cmdAsCtrl} onChange={(e) => patchRdp({ cmdAsCtrl: e.target.checked })} />
                    {cmdKey.label}
                  </label>
                  <span className="muted edit__hint">{cmdKey.hint}</span>
                </>
              )}
              <span className="muted edit__hint">如需锁定屏幕或修改密码，请使用工具栏中的「Ctrl+Alt+Del」</span>
            </div>
          </div>
        </div>
      </div>

      <div className="edit__foot">
        {error && (
          <span role="alert" className="edit__fail ellipsis">
            {error}
          </span>
        )}
        <button type="button" className="btn edit__cancel" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
          确定
        </button>
      </div>
    </Modal>
  );
}
