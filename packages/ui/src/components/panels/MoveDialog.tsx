import { useEffect, useState } from 'react';
import { blockedReason, itemsText, resolveTarget } from '../../core/file-clipboard';
import type { FileBrowser } from '../../core/file-browser';
import { joinPath, parentPath } from '../../core/paths';
import { isImeKey } from '../../core/platform';
import type { FileEntry } from '../../types';
import { FolderFillIcon, UpIcon } from '../common/Icons';
import { Modal } from '../common/Modal';

// 「移动到…」对话框，设计稿方案 A 的第三栏：上面填目标文件夹的路径，下面列出文件夹供选择。
// 单击一个文件夹把它填进输入框，双击进去再列它里面的文件夹，最上面一行回到上一级。

interface Props {
  files: FileBrowser;
  /** 要移动的项目所在的文件夹（打开对话框时的目录） */
  dir: string;
  list: readonly FileEntry[];
  onCancel(): void;
  /** 目标已经查过：存在、是文件夹、不在要移动的文件夹里面 */
  onMove(target: string): void;
}

export function MoveDialog({ files, dir, list, onCancel, onMove }: Props) {
  const [input, setInput] = useState(dir);
  /** 下面列的是哪个文件夹里的文件夹 */
  const [browse, setBrowse] = useState(dir);
  const [folders, setFolders] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const home = files.store.get().home;

  useEffect(() => {
    let live = true;
    setFolders(null);
    void files.listFolders(browse).then((got) => live && setFolders(got));
    return () => {
      live = false;
    };
  }, [files, browse]);

  const pick = (path: string) => {
    setInput(path);
    setError(null);
  };
  const enter = (path: string) => {
    setBrowse(path);
    pick(path);
  };

  const submit = async () => {
    if (checking) return;
    const target = resolveTarget(input, dir, home);
    if (!target) {
      setError('请输入目标文件夹');
      return;
    }
    setChecking(true);
    const err = await files.moveTargetError(dir, list, target);
    setChecking(false);
    if (err) setError(err);
    else onMove(target);
  };

  const up = parentPath(browse);
  const picked = resolveTarget(input, dir, home);
  return (
    <Modal title={`移动${itemsText(list)}`} onClose={onCancel} width={400} tone="sheet">
      <div className="dialog-body move">
        <label htmlFor="move-target">目标文件夹</label>
        <input
          id="move-target"
          className="field mono"
          value={input}
          autoComplete="off"
          spellCheck={false}
          onFocus={(e) => e.target.select()}
          onChange={(e) => pick(e.target.value)}
          onKeyDown={(e) => {
            if (isImeKey(e.nativeEvent)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="move__list scroll" role="group" aria-label={`${browse} 中的文件夹`}>
          {up !== null && (
            <button type="button" className="move__row" onClick={() => enter(up)}>
              <UpIcon size={13} />
              <span className="ellipsis">上一级</span>
            </button>
          )}
          {folders === null ? (
            <div className="move__empty muted">正在载入…</div>
          ) : folders.length === 0 ? (
            <div className="move__empty muted">暂无文件夹</div>
          ) : (
            folders.map((f) => {
              const path = joinPath(browse, f.name);
              // 要移动的文件夹自己和它里面不能选
              const blocked = blockedReason('cut', dir, list, path) !== null && path !== dir;
              const on = picked === path;
              return (
                <button
                  key={f.name}
                  type="button"
                  aria-pressed={on}
                  className={`move__row${on ? ' move__row--on' : ''}`}
                  disabled={blocked}
                  onClick={() => pick(path)}
                  onDoubleClick={() => enter(path)}
                >
                  <FolderFillIcon size={14} />
                  <span className="ellipsis">{f.name}</span>
                </button>
              );
            })
          )}
        </div>
        {error && (
          <span role="alert" className="dialog-error">
            {error}
          </span>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={checking} onClick={() => void submit()}>
            移动
          </button>
        </div>
      </div>
    </Modal>
  );
}
