import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  commandEditorText,
  commandEditorWidth,
  editorClearAfterSend,
  editorSendTarget,
  groupClickAction,
  lastSentSnippet,
  selectedGroup,
  sendTo,
  snippetSendTarget,
  type SendOptions,
  type SendResult,
  type SendTarget,
} from '../../core/commands-panel';
import { isModEnter, modEnterLabel } from '../../core/platform';
import type { SessionInfo, SessionManager } from '../../core/session-manager';
import {
  DEFAULT_GROUP,
  addGroup,
  addSnippet,
  currentGroup,
  groupNameError,
  groupsStore,
  listGroups,
  removeGroup,
  removeSnippet,
  renameGroup,
  snippetsStore,
  updateSnippet,
  type Snippet,
} from '../../core/snippets-store';
import { useStore } from '../../core/store';
import type { SshBackend } from '../../types';
import { useDialogs } from '../common/Dialogs';
import { FolderOutlineIcon, GearIcon, ImportIcon, NoEnterIcon } from '../common/Icons';
import { ContextMenu, Dropdown, type ContextMenuState, type MenuItem } from '../common/Menu';
import { Modal } from '../common/Modal';
import { CommandImportDialog } from './CommandImportDialog';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  /** 导入快捷命令时一键查找本机别的软件的配置 */
  backend: SshBackend;
}

type Editing =
  | { mode: 'new'; title: string; group: string | null; cmd: string }
  | { mode: 'edit'; snippet: Snippet };

/** 发送结果的提示停留多久 */
const FLASH_MS = 2000;
/**
 * 左右两块最窄多宽，和 styles/commands.css 里 .cmds__main、.cmds__editor 的 min-width 一致：
 * 都按各自最底下一行（「发送到」、下拉框、「发送」……）不换行、不挤压算的（所有者 2026-12-08 选的方案 C）。
 * 窗口窄时先压左边，压到最窄再压编辑器
 */
const MAIN_MIN = 200;
const EDITOR_MIN = 256;

/** 底栏「命令」页，照 FinalShell：左边分类和快捷命令，单击就发送；右边命令编辑器，能写多行 */
export function CommandsPanel({ manager, session, backend }: Props) {
  const dialogs = useDialogs();
  // 并排时一个窗口里可能有两个命令页，表单元素的 id 不能写死
  const uid = useId();
  const saved = useStore(groupsStore);
  const list = useStore(snippetsStore);
  const selected = useStore(selectedGroup);
  const lastId = useStore(lastSentSnippet);
  const target = useStore(snippetSendTarget);
  const text = useStore(commandEditorText);
  const editorTarget = useStore(editorSendTarget);
  const clearAfter = useStore(editorClearAfterSend);
  const width = useStore(commandEditorWidth);

  const groups = useMemo(() => listGroups(saved, list), [saved, list]);
  const group = currentGroup(groups, selected);
  const shown = list.filter((s) => s.group === group);
  const lastSent = shown.find((s) => s.id === lastId) ?? null;

  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [importing, setImporting] = useState(false);
  const [flash, setFlash] = useState<SendResult | null>(null);
  const flashTimer = useRef(0);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => () => window.clearTimeout(flashTimer.current), []);

  const send = (cmd: string, to: SendTarget, opts?: SendOptions): SendResult | null => {
    const result = sendTo(manager, session.id, to, cmd, opts);
    if (result) {
      setFlash(result);
      window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlash(null), FLASH_MS);
    }
    return result;
  };

  const sendSnippet = (s: Snippet) => {
    lastSentSnippet.set(s.id);
    send(s.cmd, target, { name: s.name, noEnter: s.noEnter });
  };

  const sendEditor = () => {
    const result = send(text, editorTarget);
    if (result?.ok && clearAfter) commandEditorText.set('');
  };

  // ---------- 分类 ----------

  const newGroup = async () => {
    const name = await dialogs.prompt({ title: '新建分类', label: '名称', validate: (v) => groupNameError(v, groups) });
    if (name === null) return;
    addGroup(name);
    selectedGroup.set(name.trim());
  };

  const renameGroupAsk = async (g: string) => {
    const name = await dialogs.prompt({ title: '重命名分类', label: '名称', initial: g, validate: (v) => groupNameError(v, groups, g) });
    if (name === null || name.trim() === g) return;
    renameGroup(g, name);
    if (group === g) selectedGroup.set(name.trim());
  };

  const removeGroupAsk = async (g: string) => {
    const n = list.filter((s) => s.group === g).length;
    if (n > 0) {
      const ok = await dialogs.confirm({
        title: '删除分类',
        message: `确定要删除分类「${g}」吗？其中的 ${n} 条命令将一并删除。`,
        okText: '删除',
        danger: true,
      });
      if (!ok) return;
    }
    removeGroup(g);
  };

  /** 分类的菜单：右键菜单和单击选中的分类弹出的菜单共用这两个处理，只是文字不同 */
  const groupItems = (g: string, labels: { rename: string; remove: string }): MenuItem[] => [
    { label: labels.rename, onSelect: () => void renameGroupAsk(g) },
    { label: labels.remove, danger: true, onSelect: () => void removeGroupAsk(g) },
  ];

  // ---------- 命令 ----------

  const newSnippet = () => setEditing({ mode: 'new', title: '新建命令', group, cmd: '' });

  /** 确认后删除，返回是否删了（编辑弹窗里删了要关掉弹窗） */
  const removeSnippetAsk = async (s: Snippet): Promise<boolean> => {
    const ok = await dialogs.confirm({ title: '删除命令', message: `确定要删除「${s.name}」吗？`, okText: '删除', danger: true });
    if (ok) removeSnippet(s.id);
    return ok;
  };

  const openMenu = (e: ReactMouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const snippetMenu = (e: ReactMouseEvent, s: Snippet) => {
    openMenu(e, [
      { label: '发送', onSelect: () => sendSnippet(s) },
      { label: '编辑…', onSelect: () => setEditing({ mode: 'edit', snippet: s }) },
      {
        label: '放入命令编辑器',
        onSelect: () => {
          commandEditorText.set(s.cmd);
          editorRef.current?.focus();
        },
      },
      { type: 'separator' },
      { label: '删除…', danger: true, onSelect: () => void removeSnippetAsk(s) },
    ]);
  };

  const optionItems: MenuItem[] = [
    { label: '发送后清空', checked: clearAfter, onSelect: () => editorClearAfterSend.set(!clearAfter) },
    { type: 'separator' },
    {
      label: '存为快捷命令…',
      disabled: !text.trim(),
      onSelect: () => setEditing({ mode: 'new', title: '存为快捷命令', group, cmd: text }),
    },
    { label: '清空', disabled: !text, onSelect: () => commandEditorText.set('') },
  ];

  return (
    <div className="cmds">
      <div className="cmds__main">
        <div role="group" aria-label="分类" className="cmds__groups">
          {groups.map((g) => {
            const on = groupClickAction(g, group) === 'menu';
            // 每个分类都包一层 Dropdown：选中前后是同一个按钮，用键盘选中后焦点不丢
            return (
              <Dropdown
                key={g}
                ariaLabel={`分类「${g}」`}
                items={groupItems(g, { rename: '重命名分类…', remove: '删除分类…' })}
                trigger={({ ref, onClick, ...menu }) => (
                  <button
                    ref={ref}
                    type="button"
                    className={`cmds__group${on ? ' cmds__group--on' : ''}`}
                    aria-pressed={on}
                    {...(on ? menu : {})}
                    onClick={on ? onClick : () => selectedGroup.set(g)}
                    onContextMenu={(e) => openMenu(e, groupItems(g, { rename: '重命名…', remove: '删除…' }))}
                  >
                    <FolderOutlineIcon size={14} />
                    {g}
                    {on && (
                      <span className="cmds__caret" aria-hidden="true">
                        ▾
                      </span>
                    )}
                  </button>
                )}
              />
            );
          })}
          <button type="button" className="cmds__add" onClick={() => void newGroup()}>
            ＋ 新建分类
          </button>
          <button type="button" className="cmds__add cmds__import" onClick={() => setImporting(true)}>
            <ImportIcon size={13} />
            导入…
          </button>
        </div>
        <div
          className="scroll cmds__box"
          onContextMenu={(e) =>
            openMenu(e, [
              { label: '新建命令…', onSelect: newSnippet },
              { label: '新建分类…', onSelect: () => void newGroup() },
              { type: 'separator' },
              { label: '导入快捷命令…', onSelect: () => setImporting(true) },
            ])
          }
        >
          <div className="cmds__flow">
            {shown.map((s) => (
              <span key={s.id} className="cmds__cmd" onContextMenu={(e) => snippetMenu(e, s)}>
                <button
                  type="button"
                  className="cmds__name"
                  data-tip={s.noEnter ? `${s.cmd}\n不自动回车` : s.cmd}
                  // 双击的第二下不再发：习惯双击的人不会把命令发两遍
                  onClick={(e) => e.detail < 2 && sendSnippet(s)}
                >
                  <span className="cmds__label">{s.name}</span>
                  {s.noEnter && <NoEnterIcon size={12} className="cmds__noEnter" role="img" aria-label="不自动回车" aria-hidden={false} />}
                </button>
                <button
                  type="button"
                  className="cmds__gear"
                  aria-label={`编辑「${s.name}」`}
                  data-tip="编辑"
                  onClick={() => setEditing({ mode: 'edit', snippet: s })}
                >
                  <GearIcon size={13} />
                </button>
              </span>
            ))}
            <button type="button" className="cmds__add cmds__add--cmd" onClick={newSnippet}>
              ＋ 新建命令
            </button>
          </div>
        </div>
        <div className="cmds__foot">
          <span role="status" className={`cmds__flash${flash ? (flash.ok ? ' cmds__flash--ok' : ' cmds__flash--fail') : ''}`}>
            {flash?.text}
          </span>
          <label htmlFor={`${uid}-target`}>发送到</label>
          <TargetSelect id={`${uid}-target`} value={target} onChange={(v) => snippetSendTarget.set(v)} />
          <button
            type="button"
            className="btn btn-primary cmds__send"
            disabled={!lastSent}
            title={lastSent ? `再次发送「${lastSent.name}」` : '请先单击一条命令'}
            onClick={() => lastSent && sendSnippet(lastSent)}
          >
            发送
          </button>
        </div>
      </div>
      <EditorSplitter />
      <div className="cmds__editor" style={{ flexBasis: width }}>
        <label htmlFor={`${uid}-editor`} className="cmds__title">
          命令编辑器
        </label>
        <textarea
          id={`${uid}-editor`}
          ref={editorRef}
          className="field mono cmds__text"
          value={text}
          placeholder={`支持多行输入，按 ${modEnterLabel} 发送`}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => commandEditorText.set(e.target.value)}
          onKeyDown={(e) => {
            if (!isModEnter(e)) return;
            e.preventDefault();
            sendEditor();
          }}
        />
        <div className="cmds__foot">
          <Dropdown
            direction="up"
            ariaLabel="命令编辑器选项"
            items={optionItems}
            trigger={(p) => (
              <button type="button" className="btn" {...p}>
                选项 ▾
              </button>
            )}
          />
          <label htmlFor={`${uid}-editor-target`} className="cmds__to">
            发送到
          </label>
          <TargetSelect id={`${uid}-editor-target`} value={editorTarget} onChange={(v) => editorSendTarget.set(v)} />
          <button type="button" className="btn btn-primary cmds__send" disabled={!text.trim()} onClick={sendEditor}>
            发送
          </button>
        </div>
      </div>
      {editing && (
        <SnippetDialog
          editing={editing}
          groups={groups}
          onClose={() => setEditing(null)}
          onSaved={(g) => selectedGroup.set(g)}
          onDelete={
            editing.mode === 'edit'
              ? async () => {
                  if (await removeSnippetAsk(editing.snippet)) setEditing(null);
                }
              : undefined
          }
        />
      )}
      {menu && <ContextMenu state={menu} onClose={() => setMenu(null)} />}
      {importing && (
        <CommandImportDialog
          backend={backend}
          onClose={() => setImporting(false)}
          onImported={(g) => g && selectedGroup.set(g)}
        />
      )}
    </div>
  );
}

function TargetSelect({ id, value, onChange }: { id: string; value: SendTarget; onChange(v: SendTarget): void }) {
  return (
    <select id={id} className="field cmds__target" value={value} onChange={(e) => onChange(e.target.value as SendTarget)}>
      <option value="current">当前会话</option>
      <option value="all">全部会话</option>
    </select>
  );
}

/** 左右两块中间的分隔条，往左拖命令编辑器变宽 */
function EditorSplitter() {
  const [dragging, setDragging] = useState(false);
  // 整块不够宽、左右都已最窄时拖不动，三个点变淡
  const [stuck, setStuck] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; width: number; max: number } | null>(null);

  useEffect(() => {
    const split = ref.current;
    const panel = split?.parentElement;
    if (!split || !panel) return;
    const check = () => setStuck(panel.getBoundingClientRect().width - split.offsetWidth <= MAIN_MIN + EDITOR_MIN + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(panel);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const move = (e: MouseEvent) => {
      const s = start.current;
      if (!s) return;
      commandEditorWidth.set(Math.round(Math.max(EDITOR_MIN, Math.min(s.max, s.width + s.x - e.clientX))));
    };
    const up = () => setDragging(false);
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [dragging]);

  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整命令编辑器宽度"
      aria-disabled={stuck || undefined}
      className={`cmds__split${dragging ? ' cmds__split--on' : ''}${stuck ? ' cmds__split--stuck' : ''}`}
      onMouseDown={(e) => {
        if (e.button !== 0 || stuck) return;
        e.preventDefault();
        const editor = e.currentTarget.nextElementSibling as HTMLElement | null;
        const panel = e.currentTarget.parentElement as HTMLElement;
        // 从现在实际的宽度开始算：窗口窄时编辑器被挤窄过，不会一拖就跳
        const w = editor?.getBoundingClientRect().width ?? EDITOR_MIN;
        const max = Math.max(EDITOR_MIN, panel.getBoundingClientRect().width - MAIN_MIN - e.currentTarget.offsetWidth);
        start.current = { x: e.clientX, width: w, max };
        setDragging(true);
      }}
    >
      <span />
      <span />
      <span />
    </div>
  );
}

function SnippetDialog({
  editing,
  groups,
  onClose,
  onSaved,
  onDelete,
}: {
  editing: Editing;
  groups: string[];
  onClose(): void;
  /** 存好后切到命令所在的分类 */
  onSaved(group: string): void;
  /** 编辑已有命令时才有：先确认，删了由调用方关掉弹窗 */
  onDelete?(): void;
}) {
  const init = editing.mode === 'edit' ? editing.snippet : null;
  // 分类全删光时只有一个默认分类可选，存的时候会自动建出来
  const options = groups.length > 0 ? groups : [DEFAULT_GROUP];
  const [name, setName] = useState(init?.name ?? '');
  const [cmd, setCmd] = useState(init ? init.cmd : editing.mode === 'new' ? editing.cmd : '');
  const [noEnter, setNoEnter] = useState(init?.noEnter === true);
  const [group, setGroup] = useState(() => {
    const want = init ? init.group : editing.mode === 'new' ? editing.group : null;
    return want !== null && options.includes(want) ? want : options[0]!;
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!cmd.trim()) return;
    const input = { name, cmd, group, noEnter };
    if (init) {
      updateSnippet(init.id, input);
      onSaved(group);
    } else {
      onSaved(addSnippet(input).group);
    }
    onClose();
  };

  return (
    <Modal title={init ? '编辑命令' : editing.mode === 'new' ? editing.title : ''} onClose={onClose} width={420} tone="sheet">
      <form className="form" onSubmit={submit}>
        <label htmlFor="snp-name" className="lbl">
          名称
        </label>
        <input id="snp-name" className="field" value={name} placeholder="例如：查看磁盘" autoComplete="off" onChange={(e) => setName(e.target.value)} />
        <label htmlFor="snp-cmd" className="lbl">
          命令
        </label>
        <textarea
          id="snp-cmd"
          className="field mono"
          rows={3}
          value={cmd}
          placeholder="df -h"
          spellCheck={false}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (isModEnter(e)) submit(e);
          }}
        />
        <span />
        <div className="snp__enter">
          <label className="check">
            <input type="checkbox" checked={noEnter} onChange={(e) => setNoEnter(e.target.checked)} />
            不自动回车
          </label>
          <span className="muted">单击该命令时，仅将文字填入终端，不发送回车。适用于需要补充参数的命令，例如在 kill -9 后填写进程号。</span>
        </div>
        <label htmlFor="snp-group" className="lbl">
          分类
        </label>
        <select id="snp-group" className="field" value={group} onChange={(e) => setGroup(e.target.value)}>
          {options.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
        <div className="form__actions">
          {onDelete && (
            <button type="button" className="btn snp__delete" onClick={onDelete}>
              删除…
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={!cmd.trim()}>
            确定
          </button>
        </div>
      </form>
    </Modal>
  );
}
