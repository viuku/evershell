import { useEffect, useId, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { chmodTargets, removeFastCommand, renameTarget, type FileBrowser, type TreeNode } from '../../core/file-browser';
import { blockedReason, dragLabel, fileClipboard, itemsText, type AskClash, type ClashChoice } from '../../core/file-clipboard';
import { COPY_DROP_TIP, copyDrop, registerCopyZone } from '../../core/file-drag';
import { formatBytesLong, formatMtime } from '../../core/format';
import { basename, isValidName, joinPath } from '../../core/paths';
import { fileKeyAction, fileKeyLabels, isImeKey, isMac, isSelectAllKey, isToggleSelect, type FileKeyAction } from '../../core/platform';
import { EDIT_MAX_BYTES } from '../../core/remote-edit';
import {
  clickSelect,
  contextSelect,
  emptySelection,
  extendTo,
  findByPrefix,
  jumpSelect,
  moveSelect,
  selectAll,
  selectOnly,
  type Selection,
} from '../../core/selection';
import type { SessionInfo } from '../../core/session-manager';
import { useMaybeStore, useStore } from '../../core/store';
import {
  findClashes,
  hasFiles,
  itemsFromDrop,
  itemsFromFiles,
  topCount,
  withoutTop,
  type PickedUploads,
  type UploadClash,
} from '../../core/upload-items';
import type { FileDragPlatform, FileEntry } from '../../types';
import { useDialogs } from '../common/Dialogs';
import { useRemoteEdit } from '../editor/remote-edit-context';
import { MoveDialog } from './MoveDialog';
import { PermissionsDialog } from './PermissionsDialog';
import { TransfersButton } from './TransfersButton';
import { useDragSelect } from './use-drag-select';
import { ghostPosition, useMoveDrag } from './use-move-drag';
import { CloseIcon, DisclosureIcon, FileIcon, FolderFillIcon, MoreIcon, NewFolderIcon, PlusIcon, RefreshIcon, UpIcon, UploadIcon } from '../common/Icons';
import { ContextMenu, type ContextMenuState, type MenuItem } from '../common/Menu';

interface Props {
  files: FileBrowser | null;
  session: SessionInfo;
  follow: boolean;
  /** 在访达中选中下载下来的文件（SshBackend.revealInFolder）；网页端没有 */
  revealInFolder?: (localPath: string) => Promise<void>;
  /** 把选中的项目拖到别的窗口的文件区（SshBackend.fileDrag，服务器之间复制）；网页端没有 */
  fileDrag?: FileDragPlatform;
}

/** 进目录时超过这么久还没列出来，就把文件表换成“正在载入”；更快的话直接换成新列表，不闪 */
const LOADING_DELAY_MS = 250;
/** 直接打字跳转：隔这么久没按键就重新开始 */
const TYPE_AHEAD_MS = 800;
/** 拖着文件这么久没收到 dragover 就当已经拖走了（鼠标停着不动时浏览器最慢约 550ms 发一次） */
const DRAG_IDLE_MS = 1000;
/** 「⋯」的菜单开着时单击它：按下时菜单已经收起，这么短时间内的这一下不再打开 */
const MORE_REOPEN_MS = 300;

/** 菜单是从哪里弹出来的：右键，或工具栏的「⋯」按钮（关掉后焦点回到按钮上） */
type MenuState = ContextMenuState & { from?: 'more' };

/** 拖着本机文件停在哪：table 是文件表的空白处或文件上（传到当前目录），row 是某个文件夹那一行，tree 是左边树上 */
interface DropTarget {
  path: string;
  where: 'table' | 'row' | 'tree';
}

/** flag 连续为 true 超过 ms 毫秒才返回 true */
function useLingering(flag: boolean, ms: number): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!flag) {
      setOn(false);
      return;
    }
    const timer = setTimeout(() => setOn(true), ms);
    return () => clearTimeout(timer);
  }, [flag, ms]);
  return flag && on;
}

/** 名字太多时只列前三个 */
function listNames(names: readonly string[]): string {
  return `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`;
}

/** 上传时目标里有同名项目，问覆盖还是跳过 */
function clashMessage(dest: string, clashes: readonly UploadClash[], total: number): string {
  const names = clashes.map((c) => c.name);
  const head =
    names.length === 1 ? `「${dest}」中已存在同名的「${names[0]}」。` : `「${dest}」中已存在 ${names.length} 个同名项目：${listNames(names)}。`;
  const what = clashes.some((c) => c.merge)
    ? '覆盖时同名文件夹将合并，其中的同名文件将被替换且无法恢复。'
    : '覆盖后，服务器上原有的文件将无法恢复。';
  const rest = total - clashes.length;
  return `${head}${what}${rest > 0 ? `选择「跳过」将只上传其余 ${rest} 项。` : ''}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** SFTP 文件面板：左边目录树，右边文件表 */
export function FilesPanel({ files, session, follow, revealInFolder, fileDrag }: Props) {
  const state = useMaybeStore(files ? files.store : null);
  // 网络慢时进目录要等一会儿，不提示的话像没点上（所有者 2026-10-23 报的）
  const slowLoading = useLingering(!!state?.loading, LOADING_DELAY_MS);
  // 进了记住的目录、或者刷新时，列表照常显示，向服务器核对超过同样的时间才让「刷新」按钮转圈（所有者 2026-12-08 定）
  const slowRefresh = useLingering(!!state?.refreshing, LOADING_DELAY_MS);
  const dialogs = useDialogs();
  const remoteEdit = useRemoteEdit();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const pathRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const moreClosedAt = useRef(0);
  const rowId = useId();
  /** 正在读进编辑器的文件：路径 → 进度（0～1，还没开始读时为 null）。网络慢时那一行显示“打开中”，不然像没点上 */
  const [opening, setOpening] = useState<ReadonlyMap<string, number | null>>(new Map());
  const markOpening = (path: string, progress: number | null | undefined) =>
    setOpening((m) => {
      const next = new Map(m);
      if (progress === undefined) next.delete(path);
      else next.set(path, progress);
      return next;
    });
  const [drop, setDrop] = useState<DropTarget | null>(null);
  /** 文件权限对话框开着时，改的是哪个目录里的哪几项 */
  const [permFor, setPermFor] = useState<{ dir: string; list: readonly FileEntry[] } | null>(null);
  /** 「移动到…」对话框开着时，移动的是哪个目录里的哪几项 */
  const [moveFor, setMoveFor] = useState<{ dir: string; list: readonly FileEntry[] } | null>(null);
  /** 在已选中的行上按住拖动：把选中的项目拖到文件夹上移动 */
  const moveDrag = useMoveDrag();
  /** 剪切、复制的项目（全应用一份，core/file-clipboard.ts） */
  const clip = useStore(fileClipboard);
  /** 点「上传」时的目录：文件选择框开着时目录可能换了（跟随终端目录），仍传到点的时候那个目录 */
  const uploadDir = useRef<string | null>(null);
  /** 上一次列出来的行。换目录后新列表回来前先照旧显示（不能操作），超过 LOADING_DELAY_MS 才换成“正在载入” */
  const settled = useRef<{ of: FileBrowser; rows: readonly FileEntry[] } | null>(null);
  /** 拖着文件进出文件区里各个元素的层数，减到 0 就是拖出去了 */
  const dropDepth = useRef(0);
  const dropIdle = useRef<number | undefined>(undefined);
  const typed = useRef({ text: '', at: 0 });
  /** 键盘移动了选中：画完后把那一行滚进视野 */
  const reveal = useRef(false);
  /** 并排时别的文件区拖到这里（docs/specs/split-view.md）：这块文件区登记自己，拖到这里时画高亮；松手后由这里复制过来 */
  const copyTo = useStore(copyDrop);
  const askRef = useRef<AskClash | null>(null);
  useEffect(() => {
    if (!files) return;
    return registerCopyZone(session.id, { files, ask: (message) => askRef.current?.(message) ?? Promise.resolve('cancel') });
  }, [files, session.id]);

  const order = () => (files ? files.store.get().entries.map((e) => e.name) : []);
  const setSel = (sel: Selection) => files?.setSelection(sel);
  const startDrag = useDragSelect((name) => {
    if (files) setSel(extendTo(files.store.get().selection, order(), name));
  });

  // 勾选“跟随终端目录”时，终端 cd 到哪里文件区就跳到哪里
  const termCwd = session.cwd;
  useEffect(() => {
    if (!follow || !files || !termCwd) return;
    if (files.store.get().cwd !== termCwd) void files.open(termCwd);
  }, [follow, files, termCwd]);

  const focusName = state?.selection.focus ?? null;
  useEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    const rows = tableRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [];
    [...rows].find((r) => r.dataset.row === focusName)?.scrollIntoView({ block: 'nearest' });
  }, [focusName]);

  useEffect(() => () => window.clearTimeout(dropIdle.current), []);

  if (session.status !== 'connected' || !files || !state) {
    return (
      // 未连接的这块也标上会话：别的文件区拖过来时显示「不能放」
      <div className="empty bottom__offline" data-files-for={session.id}>
        {session.status === 'connecting' ? '正在连接…' : '会话已断开，重新连接后将显示远程文件'}
      </div>
    );
  }

  const cwd = state.cwd ?? '/';
  if (!state.loading) settled.current = { of: files, rows: state.entries };
  // 别的会话标签的文件区留下的不算
  const staleRows = settled.current?.of === files ? settled.current.rows : [];
  const names = state.entries.map((e) => e.name);
  const picked = state.entries.filter((e) => state.selection.ids.has(e.name));
  const focusIndex = focusName === null ? -1 : names.indexOf(focusName);
  /** 剪切了、还没粘贴的项目在这个目录里：这些行变淡 */
  const cutNames = clip?.mode === 'cut' && clip.owner === files && clip.dir === cwd ? new Set(clip.entries.map((e) => e.name)) : null;
  const moveTarget = moveDrag.drag?.target ?? null;
  /** 别的文件区拖到这里、能放下时放到哪 */
  const copyHere = copyTo && copyTo.to === session.id && copyTo.ok ? copyTo : null;
  // 处理事件时用最新的目录和选中，不用画这一帧时的。换目录时旧行马上清空（core/file-browser.ts 的 open），
  // 所以这两样总是对得上；操作从发起时起就用这一份，确认框和执行的是同一个目录
  const current = () => files.selectedEntries();
  const here = () => files.store.get().cwd ?? '/';

  const nameError = (v: string, keep?: string) => {
    if (keep !== undefined && renameTarget(keep, v) === null) return null;
    const name = v.trim();
    if (!isValidName(name)) return '名称不能为空，且不能包含 /';
    if (files.store.get().entries.some((e) => e.name === name)) return '已存在同名项目';
    return null;
  };

  const newFolder = async (dir: string) => {
    const name = await dialogs.prompt({
      title: '新建文件夹',
      label: `在 ${dir} 下新建`,
      initial: '未命名文件夹',
      validate: (v) => nameError(v),
    });
    if (name) await files.mkdir(dir, name.trim());
  };

  const newFile = async (dir: string) => {
    const name = await dialogs.prompt({
      title: '新建文件',
      label: `在 ${dir} 下新建`,
      initial: '未命名文件',
      validate: (v) => nameError(v),
    });
    if (name) await files.createFile(dir, name.trim());
  };

  const rename = async (dir: string, entry: FileEntry) => {
    const input = await dialogs.prompt({
      title: '重命名',
      label: entry.name,
      initial: entry.name,
      okText: '重命名',
      validate: (v) => nameError(v, entry.name),
    });
    const name = input === null ? null : renameTarget(entry.name, input);
    if (name) await files.rename(dir, entry, name);
  };

  /** 确认框里的目录和条目就是要删的，执行时不再读当前目录 */
  const remove = async (dir: string, list: readonly FileEntry[]) => {
    const one = list.length === 1 ? list[0] : undefined;
    if (list.length === 0) return;
    const ok = await dialogs.confirm({
      title: one ? (one.kind === 'dir' ? '删除文件夹' : '删除文件') : `删除 ${list.length} 项`,
      message: one
        ? one.kind === 'dir'
          ? `确定要删除文件夹「${one.name}」及其中的全部内容吗？远程文件删除后无法恢复。`
          : `确定要删除「${one.name}」吗？远程文件删除后无法恢复。`
        : `确定要删除选中的 ${list.length} 项吗？${list.some((e) => e.kind === 'dir') ? '其中的文件夹将连同全部内容一起删除，' : ''}远程文件删除后无法恢复。`,
      okText: '删除',
      danger: true,
    });
    if (ok) await files.removeMany(dir, list);
  };

  /** 快速删除：确认框里写出将在服务器上执行的命令，和执行的是同一个目录 */
  const removeFast = async (dir: string, list: readonly FileEntry[]) => {
    if (list.length === 0) return;
    const one = list.length === 1 ? list[0] : undefined;
    const ok = await dialogs.confirm({
      title: '快速删除',
      message: `确定要使用 rm 命令删除${one ? `「${one.name}」` : `选中的 ${list.length} 项`}吗？${list.some((e) => e.kind === 'dir') ? '文件夹将连同全部内容一起删除，' : ''}删除后无法恢复。`,
      detail: removeFastCommand(dir, list),
      okText: '删除',
      danger: true,
    });
    if (ok) await files.removeFast(dir, list);
  };

  /** 下载：选中的含文件夹时，平台得能下载文件夹（网页端不能） */
  const canDownload = (list: readonly FileEntry[]) =>
    list.length > 0 && (files.canDownloadDirs || list.every((e) => e.kind !== 'dir'));

  /** 双击、右键「打开」：读进编辑器，改完保存直接传回服务器；打不开的问要不要下载 */
  const edit = async (dir: string, entry: FileEntry) => {
    if (!remoteEdit) return;
    const offer = async (title: string, message: string) => {
      const ok = await dialogs.confirm({ title, message, okText: '下载到本机' });
      if (ok) await files.download(dir, entry);
    };
    const path = joinPath(dir, entry.name);
    if (opening.has(path)) return;
    markOpening(path, null);
    try {
      const r = await remoteEdit
        .open(session.id, path, (p) => markOpening(path, p.total > 0 ? p.done / p.total : 1))
        .finally(() => markOpening(path, undefined));
      if (r.kind === 'too-large') {
        await offer('该文件无法在编辑器中打开', `「${entry.name}」大小为 ${formatBytesLong(r.size)}，编辑器最多只能打开 ${EDIT_MAX_BYTES / 2 ** 20} MB 的文件。`);
      } else if (r.kind === 'not-text') {
        await offer('该文件无法在编辑器中打开', `「${entry.name}」似乎不是文本文件，可能是图片、压缩包或程序。`);
      }
    } catch (err) {
      await dialogs.alert('无法打开该文件', errorText(err));
    }
  };

  /** 双击：目录进去，文件编辑；链接先当文件编辑，指向目录的话进目录 */
  const activate = (dir: string, entry: FileEntry) => {
    if (entry.kind === 'dir') void files.open(joinPath(dir, entry.name));
    else if (entry.kind === 'link') void openLink(dir, entry);
    else void edit(dir, entry);
  };

  const openLink = async (dir: string, entry: FileEntry) => {
    const path = joinPath(dir, entry.name);
    const target = await files.statTarget(path);
    if (target?.kind === 'dir') void files.open(path);
    else void edit(dir, entry);
  };

  /** 选中的每一项一行；什么都没选时复制当前目录 */
  const copyPaths = async (dir: string, list: readonly FileEntry[]) => {
    const text = list.length > 0 ? list.map((e) => joinPath(dir, e.name)).join('\n') : dir;
    try {
      await navigator.clipboard.writeText(text);
    } catch (err) {
      files.showError(`无法复制路径：${errorText(err)}`);
    }
  };

  /** 移动、复制到的文件夹里有同名项目：和上传一样问覆盖还是跳过，正文由 core/file-clipboard.ts 拼好 */
  const askClash = (message: string) =>
    dialogs.choose({
      title: '存在同名项目',
      message,
      actions: [
        { id: 'cancel', label: '取消' },
        { id: 'overwrite', label: '覆盖', tone: 'danger' },
        { id: 'skip', label: '跳过', tone: 'primary' },
      ],
      cancel: 'cancel',
      aside: 'cancel',
    }) as Promise<ClashChoice>;
  askRef.current = askClash;

  const paste = (dest: string) => {
    if (files.canPaste(dest)) void files.paste(dest, askClash);
  };

  /** 拖到文件夹上松开：先确认（设计稿方案 A），再移动 */
  const dropMove = async (dir: string, list: readonly FileEntry[], dest: string) => {
    const ok = await dialogs.confirm({
      title: '移动项目',
      message: `确定要将${itemsText(list)}移动到「${basename(dest)}」吗？`,
      okText: '移动',
    });
    if (ok) await files.moveMany(dir, list, dest, askClash);
  };

  /** 上传到 dest：有同名的先问覆盖还是跳过 */
  const uploadTo = async (dest: string, got: PickedUploads) => {
    const bad = got.unreadable;
    if (bad.length > 0) {
      files.showError(bad.length === 1 ? `无法读取「${bad[0]}」，已跳过` : `无法读取 ${bad.length} 个项目（${listNames(bad)}），已跳过`);
    }
    let items = got.items;
    if (items.length === 0) return;
    const existing = await files.existing(dest);
    const clashes = findClashes(items, existing);
    if (clashes.length > 0) {
      const choice = await dialogs.choose({
        title: '存在同名项目',
        message: clashMessage(dest, clashes, topCount(items)),
        actions: [
          { id: 'cancel', label: '取消' },
          { id: 'overwrite', label: '覆盖', tone: 'danger' },
          { id: 'skip', label: '跳过', tone: 'primary' },
        ],
        cancel: 'cancel',
        aside: 'cancel',
      });
      if (choice === 'cancel') return;
      if (choice === 'skip') items = withoutTop(items, clashes.map((c) => c.name));
    }
    await files.upload(dest, items);
  };

  /** 打开文件选择框，选好后传到 dir */
  const pickUpload = (dir: string) => {
    uploadDir.current = dir;
    uploadRef.current?.click();
  };

  const onUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const got = itemsFromFiles(e.target.files ? [...e.target.files] : []);
    e.target.value = '';
    void uploadTo(uploadDir.current ?? here(), got);
  };

  const L = fileKeyLabels;
  /**
   * 右键菜单，照 FinalShell 的顺序；dir、list 是右键时的目录和选中的项（点在空白处时为空）。
   * pasteDir 是「粘贴」放到哪：右键点在文件夹那一行上时是那个文件夹，其余是当前目录
   */
  const contextItems = (dir: string, list: readonly FileEntry[], pasteDir: string = dir): MenuItem[] => {
    const one = list.length === 1 ? list[0] : undefined;
    return [
      { label: '刷新', hint: L.refresh, onSelect: () => files.refresh() },
      { type: 'separator' },
      { label: '打开', hint: L.open, disabled: !one, onSelect: () => one && activate(dir, one) },
      { type: 'separator' },
      { label: '复制路径', hint: L.copyPath, onSelect: () => void copyPaths(dir, list) },
      { type: 'separator' },
      { label: '下载', disabled: !canDownload(list), onSelect: () => void files.downloadMany(dir, list) },
      { label: '上传…', onSelect: () => pickUpload(dir) },
      { type: 'separator' },
      ...(files.canPack
        ? ([
            { label: '打包传输', disabled: list.length === 0, onSelect: () => void files.packDownload(dir, list) },
            { type: 'separator' },
          ] satisfies MenuItem[])
        : []),
      {
        type: 'submenu',
        label: '新建',
        items: [
          { label: '文件夹…', hint: L.newFolder, onSelect: () => void newFolder(dir) },
          { label: '文件…', onSelect: () => void newFile(dir) },
        ],
      },
      { type: 'separator' },
      { label: '剪切', hint: L.cut, disabled: list.length === 0, onSelect: () => files.clip('cut', dir, list) },
      { label: '复制', hint: L.copy, disabled: list.length === 0, onSelect: () => files.clip('copy', dir, list) },
      {
        label: '粘贴',
        hint: L.paste,
        disabled: !files.canPaste(pasteDir),
        // 别的服务器上「复制」的：菜单文字不变，将指针悬停在其上时提示来源（远程桌面设计稿第 9 块）
        note: clip?.mode === 'copy' && clip.source && clip.owner !== files ? `从 ${clip.source.server} 复制` : undefined,
        onSelect: () => paste(pasteDir),
      },
      { label: '移动到…', disabled: list.length === 0, onSelect: () => setMoveFor({ dir, list }) },
      { type: 'separator' },
      { label: '重命名…', hint: L.rename, disabled: !one, onSelect: () => one && void rename(dir, one) },
      { label: '删除…', hint: L.delete, danger: true, disabled: list.length === 0, onSelect: () => void remove(dir, list) },
      { label: '快速删除（rm 命令）…', danger: true, disabled: list.length === 0, onSelect: () => void removeFast(dir, list) },
      { type: 'separator' },
      // 符号链接不改权限（改到的是它指向的文件），全是链接时这一项不能点
      { label: '文件权限…', disabled: chmodTargets(list).length === 0, onSelect: () => setPermFor({ dir, list }) },
    ];
  };

  const openMenu = (e: MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  /**
   * 工具栏的「⋯」：弹出和右键完全一样的菜单，作用于选中的项；没选中时同在空白处右键，只有能用的项可点。
   * 手机上没有右键，这是同一份菜单的可点入口
   */
  const openMore = () => {
    if (performance.now() - moreClosedAt.current < MORE_REOPEN_MS) return;
    const r = moreRef.current?.getBoundingClientRect();
    if (!r) return;
    setMenu({ x: r.left, y: r.bottom + 4, flipY: r.top - 4, items: contextItems(here(), current()), from: 'more' });
  };

  const runKey = (action: FileKeyAction) => {
    const dir = here();
    const list = current();
    const one = list.length === 1 ? list[0] : undefined;
    switch (action) {
      case 'open':
        if (one) activate(dir, one);
        break;
      case 'up':
        files.up();
        break;
      case 'rename':
        if (one) void rename(dir, one);
        break;
      case 'delete':
        void remove(dir, list);
        break;
      case 'newFolder':
        void newFolder(dir);
        break;
      case 'refresh':
        files.refresh();
        break;
      case 'copyPath':
        void copyPaths(dir, list);
        break;
      case 'focusPath':
        pathRef.current?.focus();
        pathRef.current?.select();
        break;
      case 'cut':
      case 'copy':
        files.clip(action, dir, list);
        break;
      case 'paste':
        paste(dir);
        break;
    }
  };

  // 文件列表的键盘操作：方向键移动（按住 Shift 连选），Home / End，全选，Esc 取消，直接打字跳到那个名字；
  // 其余快捷键见 core/platform.ts 的 fileKeyAction
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || isImeKey(e.nativeEvent)) return;
    const sel = files.store.get().selection;
    const all = order();
    const action = fileKeyAction(e);
    const bare = !e.metaKey && !e.ctrlKey && !e.altKey;
    if (action) {
      e.preventDefault();
      runKey(action);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && bare) {
      e.preventDefault();
      reveal.current = true;
      setSel(moveSelect(sel, all, e.key === 'ArrowDown' ? 1 : -1, e.shiftKey));
    } else if ((e.key === 'Home' || e.key === 'End') && bare) {
      e.preventDefault();
      reveal.current = true;
      setSel(jumpSelect(sel, all, e.key === 'Home' ? 'first' : 'last', e.shiftKey));
    } else if (isSelectAllKey(e)) {
      e.preventDefault();
      setSel(selectAll(sel, all));
    } else if (e.key === 'Escape' && bare && files.cancelCut()) {
      // 先取消剪切（被剪切的行恢复原样），再按一次才取消选择
      e.preventDefault();
    } else if (e.key === 'Escape' && sel.ids.size > 0) {
      e.preventDefault();
      setSel(emptySelection);
    } else if (bare && e.key.length === 1 && e.key !== ' ') {
      const now = Date.now();
      const t = typed.current;
      t.text = (now - t.at > TYPE_AHEAD_MS ? '' : t.text) + e.key;
      t.at = now;
      const i = findByPrefix(all, t.text);
      const name = i === null ? undefined : all[i];
      if (name !== undefined) {
        reveal.current = true;
        setSel(selectOnly(name));
      }
    }
  };

  // ---- 从访达 / 资源管理器拖进来上传 ----

  /** target 为 null：拖到了不能放的地方（工具栏） */
  const dragOver = (target: DropTarget | null) => (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    window.clearTimeout(dropIdle.current);
    dropIdle.current = window.setTimeout(() => setDrop(null), DRAG_IDLE_MS);
    if (!target) {
      setDrop(null);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    setDrop((d) => (d && d.path === target.path && d.where === target.where ? d : target));
  };

  const dropOn = (path: string) => (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dropDepth.current = 0;
    window.clearTimeout(dropIdle.current);
    setDrop(null);
    // 文件清单要在这里同步取出来，事件处理完就读不到了
    void itemsFromDrop(e.dataTransfer).then((got) => uploadTo(path, got));
  };

  return (
    <div
      className="files"
      data-files-for={session.id}
      onDragEnter={(e) => {
        if (hasFiles(e.dataTransfer)) dropDepth.current++;
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        dropDepth.current = Math.max(0, dropDepth.current - 1);
        if (dropDepth.current === 0) setDrop(null);
      }}
      onDragOver={dragOver(null)}
    >
      <nav aria-label="目录" className="files__tree scroll">
        <TreeRow
          node={state.root}
          depth={0}
          cwd={cwd}
          files={files}
          dropPath={
            drop?.where === 'tree'
              ? drop.path
              : moveTarget?.where === 'tree'
                ? moveTarget.path
                : copyHere?.where === 'tree'
                  ? copyHere.path
                  : null
          }
          onDragOverPath={(path) => dragOver({ path, where: 'tree' })}
          onDropPath={dropOn}
        />
      </nav>
      <div className="files__main">
        <div className="files__toolbar">
          <button type="button" className="tb tb--sm" aria-label="上级目录" disabled={cwd === '/'} onClick={() => files.up()}>
            <UpIcon size={14} />
          </button>
          <label htmlFor={`${rowId}-path`} className="sr-only">
            当前路径
          </label>
          <input
            ref={pathRef}
            id={`${rowId}-path`}
            className="field files__path mono"
            value={pathDraft ?? cwd}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setPathDraft(e.target.value)}
            onBlur={() => setPathDraft(null)}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if (e.key === 'Enter' && pathDraft) {
                void files.open(pathDraft.trim() || '/');
                setPathDraft(null);
              } else if (e.key === 'Escape') setPathDraft(null);
            }}
          />
          <button type="button" className="btn" onClick={() => pickUpload(here())}>
            上传
          </button>
          <input ref={uploadRef} type="file" multiple className="sr-only" tabIndex={-1} onChange={onUpload} />
          <button
            type="button"
            className="btn"
            disabled={!canDownload(picked)}
            onClick={() => void files.downloadMany(here(), current())}
          >
            下载
          </button>
          <button type="button" className="tb tb--sm" aria-label="新建文件夹" onClick={() => void newFolder(here())}>
            <NewFolderIcon size={14} />
          </button>
          <button
            type="button"
            className={`tb tb--sm${slowRefresh ? ' files__refresh--spin' : ''}`}
            aria-label="刷新"
            aria-busy={slowRefresh || undefined}
            onClick={() => files.refresh()}
          >
            <RefreshIcon size={14} />
          </button>
          <button
            ref={moreRef}
            type="button"
            className="tb tb--sm"
            aria-label="更多操作"
            data-tip="更多操作"
            aria-haspopup="menu"
            aria-expanded={menu?.from === 'more'}
            onClick={openMore}
          >
            <MoreIcon size={14} />
          </button>
          <TransfersButton reveal={revealInFolder} />
        </div>
        {state.opError && (
          <div role="alert" className="inline-error">
            <span className="ellipsis">{state.opError}</span>
            <button type="button" className="tb" aria-label="关闭提示" onClick={() => files.clearOpError()}>
              <CloseIcon size={8} />
            </button>
          </div>
        )}
        <div className="files__body">
          <div
            ref={tableRef}
            className="files__table scroll"
            role="listbox"
            aria-label="文件"
            aria-multiselectable="true"
            aria-activedescendant={focusIndex >= 0 ? `${rowId}-${focusIndex}` : undefined}
            tabIndex={0}
            onKeyDown={onKey}
            onMouseDown={(e) => {
              // 点在最后一行下面的空白处：取消选择（按在滚动条上不算）
              if (e.target !== e.currentTarget || e.button !== 0) return;
              const el = e.currentTarget;
              const r = el.getBoundingClientRect();
              if (e.clientX - r.left > el.clientWidth || e.clientY - r.top > el.clientHeight) return;
              if (!isToggleSelect(e) && !e.shiftKey) setSel(emptySelection);
            }}
            onContextMenu={(e) => {
              setSel(emptySelection);
              openMenu(e, contextItems(here(), []));
            }}
            onDragOver={dragOver({ path: cwd, where: 'table' })}
            onDrop={dropOn(cwd)}
          >
            <div className="files__inner">
              <div className="grid-head grid-head--sticky files__cols">
                <span>名称</span>
                <span className="files__right">大小</span>
                <span>修改时间</span>
                <span>权限</span>
                <span>所有者</span>
              </div>
              {state.error ? (
                <div className="empty">{state.error}</div>
              ) : state.loading && (state.entries.length === 0 || slowLoading) ? (
                slowLoading ? (
                  <div className="files__loading" role="status">
                    <span className="files__loading-box">
                      <span className="files__spinner" aria-hidden="true" />
                      正在载入…
                    </span>
                  </div>
                ) : (
                  // 刚换目录、新列表还没回来：先照旧显示上一个目录的行，不闪一下“正在载入”；
                  // 这些行点不了、拖不上去，免得拼出「新目录/旧文件名」
                  staleRows.map((f) => (
                    <div key={f.name} className="grid-row files__cols files__row files__row--stale" aria-hidden="true">
                      <RowCells entry={f} />
                    </div>
                  ))
                )
              ) : state.entries.length === 0 ? (
                <div className="empty">此目录为空</div>
              ) : (
                state.entries.map((f, i) => {
                  const on = state.selection.ids.has(f.name);
                  const path = joinPath(cwd, f.name);
                  const loading = opening.has(path);
                  const progress = opening.get(path) ?? null;
                  const isDropTarget =
                    (drop?.where === 'row' && drop.path === path) ||
                    (moveTarget?.where === 'row' && moveTarget.path === path) ||
                    (copyHere?.where === 'row' && copyHere.path === path);
                  return (
                    // 行不接收焦点，键盘操作由外层列表接管
                    <div
                      key={f.name}
                      id={`${rowId}-${i}`}
                      data-row={f.name}
                      role="option"
                      className={`grid-row files__cols files__row${on ? ' grid-row--on' : ''}${isDropTarget ? ' files__row--drop' : ''}${cutNames?.has(f.name) ? ' files__row--cut' : ''}`}
                      data-move-target={f.kind === 'dir' ? path : undefined}
                      data-move-where="row"
                      aria-busy={loading || undefined}
                      aria-selected={on}
                      onMouseDown={(e) => {
                        // Mac 上 Ctrl+单击是右键，交给 onContextMenu
                        if (e.button !== 0 || (isMac && e.ctrlKey)) return;
                        const mods = { toggle: isToggleSelect(e), range: e.shiftKey };
                        // 在已选中的行上按住：拖动是把选中的项目移到文件夹上（设计稿方案 A）；没拖动就松开，照单击处理
                        if (!mods.toggle && !mods.range && files.store.get().selection.ids.has(f.name)) {
                          const dir = here();
                          const list = current();
                          moveDrag.start(e, {
                            label: dragLabel(list),
                            canDrop: (dest) => blockedReason('cut', dir, list, dest) === null,
                            onDrop: (dest) => void dropMove(dir, list, dest),
                            onClick: () => setSel(clickSelect(files.store.get().selection, order(), f.name, mods)),
                            // 拖到并排的另一块文件区、别的窗口的文件区：从这台服务器直接复制过去
                            copy: {
                              from: session.id,
                              payload: () => files.dragPayload(dir, list),
                              out: fileDrag,
                              // 拖出窗口没成（比如选中的项目过多）：原因显示在文件表上方
                              failed: (message) => files.showError(message),
                            },
                          });
                          return;
                        }
                        const next = clickSelect(files.store.get().selection, order(), f.name, mods);
                        setSel(next);
                        // 按住加选键单击、取消了这一项时不开始拖动
                        if (mods.toggle && !mods.range && !next.ids.has(f.name)) return;
                        if (tableRef.current) startDrag(e, tableRef.current, f.name);
                      }}
                      onDoubleClick={(e) => {
                        if (!isToggleSelect(e) && !e.shiftKey) activate(cwd, f);
                      }}
                      onContextMenu={(e) => {
                        e.stopPropagation();
                        setSel(contextSelect(files.store.get().selection, f.name));
                        openMenu(e, contextItems(here(), current(), f.kind === 'dir' ? joinPath(here(), f.name) : here()));
                      }}
                      onDragOver={f.kind === 'dir' ? dragOver({ path, where: 'row' }) : undefined}
                      onDrop={f.kind === 'dir' ? dropOn(path) : undefined}
                    >
                      <RowCells entry={f} opening={loading ? progress : undefined} />
                      {loading && (
                        <span
                          className={`files__open-bar${progress === null ? ' files__open-bar--wait' : ''}`}
                          style={{ width: `${(progress ?? 0) * 100}%` }}
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
          {state.busy && (
            <div className="files__busy" role="status">
              <span className="files__loading-box">
                <span className="files__spinner" aria-hidden="true" />
                {state.busy}
              </span>
            </div>
          )}
          {(drop?.where === 'table' || copyHere?.where === 'table') && <div className="files__drop-frame" aria-hidden="true" />}
          {drop ? (
            <div className="files__drop-tip" role="status">
              <UploadIcon size={13} />
              <span>松开即可上传到</span>
              <span className="mono ellipsis">{drop.path}</span>
            </div>
          ) : (
            copyHere && (
              <div className="files__drop-tip" role="status">
                <PlusIcon size={13} />
                <span>{COPY_DROP_TIP}</span>
                <span className="mono ellipsis">{copyHere.path}</span>
              </div>
            )
          )}
        </div>
      </div>
      {permFor && (
        <PermissionsDialog
          cwd={permFor.dir}
          entries={permFor.list}
          onCancel={() => setPermFor(null)}
          onApply={(mode, scope) => {
            const { dir, list } = permFor;
            setPermFor(null);
            void files.chmodMany(dir, list, mode, scope);
          }}
        />
      )}
      {moveFor && (
        <MoveDialog
          files={files}
          dir={moveFor.dir}
          list={moveFor.list}
          onCancel={() => setMoveFor(null)}
          onMove={(target) => {
            const { dir, list } = moveFor;
            setMoveFor(null);
            void files.moveMany(dir, list, target, askClash);
          }}
        />
      )}
      {moveDrag.drag && (
        // 拖动时跟着指针的「名称 等 N 项」
        // 拖到并排的另一块文件区上：能放时带加号，不能放时变灰、带禁止标记
        <div
          ref={moveDrag.ghostRef}
          className={`files__drag-ghost${moveDrag.drag.copy ? ` files__drag-ghost--${moveDrag.drag.copy}` : ''}`}
          style={ghostPosition(moveDrag.drag.x, moveDrag.drag.y)}
          aria-hidden="true"
        >
          {moveDrag.drag.copy && <span className="files__drag-mark">{moveDrag.drag.copy === 'ok' ? '+' : '⊘'}</span>}
          {moveDrag.drag.label}
        </div>
      )}
      {menu && (
        <ContextMenu
          state={menu}
          onClose={() => {
            setMenu(null);
            // 焦点回到弹出菜单的地方（文件列表或「⋯」按钮）：菜单里点开的对话框关掉后焦点也会回到这里，可以接着用键盘
            if (menu.from === 'more') {
              moreClosedAt.current = performance.now();
              moreRef.current?.focus();
            } else {
              tableRef.current?.focus();
            }
          }}
        />
      )}
    </div>
  );
}

/** 文件表一行里的各列；opening 是正在读进编辑器的进度（还没开始读为 null，没在读为 undefined） */
function RowCells({ entry: f, opening }: { entry: FileEntry; opening?: number | null }) {
  return (
    <>
      <span className="files__name">
        {f.kind === 'dir' ? <FolderFillIcon size={15} /> : <FileIcon size={15} style={{ opacity: 0.7, flex: '0 0 auto' }} />}
        <span className="ellipsis">{f.name}</span>
      </span>
      <span className="files__right muted">
        {opening !== undefined
          ? `正在打开${opening === null ? '…' : ` ${Math.floor(opening * 100)}%`}`
          : f.kind === 'dir'
            ? '--'
            : f.kind === 'link'
              ? '链接'
              : formatBytesLong(f.size)}
      </span>
      <span className="muted">{formatMtime(f.mtime)}</span>
      <span className="muted mono files__perm">{f.perm}</span>
      <span className="muted ellipsis">{f.owner}</span>
    </>
  );
}

interface TreeRowProps {
  node: TreeNode;
  depth: number;
  cwd: string;
  files: FileBrowser;
  /** 拖着文件停在哪个目录上 */
  dropPath: string | null;
  onDragOverPath(path: string): (e: DragEvent) => void;
  onDropPath(path: string): (e: DragEvent) => void;
}

function TreeRow({ node, depth, cwd, files, dropPath, onDragOverPath, onDropPath }: TreeRowProps) {
  const on = node.path === cwd;
  return (
    <>
      <div
        className={`tree__row${on ? ' tree__row--on' : ''}${dropPath === node.path ? ' tree__row--drop' : ''}`}
        style={{ paddingLeft: 4 + depth * 14 }}
        data-move-target={node.path}
        data-move-where="tree"
        onDragOver={onDragOverPath(node.path)}
        onDrop={onDropPath(node.path)}
      >
        <button
          type="button"
          className="tree__toggle"
          aria-label={node.expanded ? '折叠' : '展开'}
          aria-expanded={node.expanded}
          onClick={() => void files.toggleNode(node.path)}
        >
          {node.children?.length === 0 && !node.loading ? null : <DisclosureIcon open={node.expanded} />}
        </button>
        <button type="button" className="tree__pick mono" title={node.path} onClick={() => void files.open(node.path)}>
          <FolderFillIcon size={14} />
          <span className="ellipsis">{node.name}</span>
          {node.loading && <span className="tree__loading">…</span>}
        </button>
      </div>
      {node.expanded &&
        node.children?.map((c) => (
          <TreeRow
            key={c.path}
            node={c}
            depth={depth + 1}
            cwd={cwd}
            files={files}
            dropPath={dropPath}
            onDragOverPath={onDragOverPath}
            onDropPath={onDropPath}
          />
        ))}
    </>
  );
}
