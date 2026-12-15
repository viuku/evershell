import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { commandBarText, commandBoxMaxHeight } from '../../core/command-bar';
import { clearHistory, historyItems, historyStore, historyText } from '../../core/history-store';
import { isImeKey, shiftEnterLabel, shortcutLabel } from '../../core/platform';
import type { SessionStatus } from '../../core/session-manager';
import { useStore } from '../../core/store';
import { useDialogs } from '../common/Dialogs';
import { BoltIcon, DownIcon, GearIcon, HistoryIcon, MoreIcon, PaletteIcon, SearchIcon, SplitIcon, UpIcon } from '../common/Icons';
import { Dropdown, type MenuItem } from '../common/Menu';
import { HistoryMenu } from './HistoryMenu';

interface Props {
  /** 输入框里还没发出去的命令（每个会话各存一份，切标签不串）；onDraft 每次改动时存回去 */
  draft: string;
  onDraft(text: string): void;
  lookOpen: boolean;
  onToggleLook(): void;
  /** 发到当前会话；返回 false 表示没发出去（未连接） */
  onSend(cmd: string): boolean;
  status: SessionStatus;
  /** 闪电：连着就断开，断开了就重连 */
  onToggleConnection(): void;
  findOpen: boolean;
  onToggleFind(): void;
  /** 打开这台服务器的「编辑连接」；连接管理器里没有这条记录时为 null */
  onEditConnection: (() => void) | null;
  bottomOpen: boolean;
  onToggleBottom(): void;
  /**
   * 「并排显示」按钮（docs/specs/split-view.md）：id 是这个会话标签，paired 是它正在并排，onOpen 在按钮旁打开并排列表。
   * 不给（小窗）时没有这个按钮
   */
  split?: { id: string; paired: boolean; onOpen(anchor: DOMRect): void };
}

const BOLT_TITLES: Record<SessionStatus, string> = {
  connected: '已连接，单击可断开',
  connecting: '正在连接…',
  closed: '已断开，单击可重新连接',
  error: '已断开，单击可重新连接',
};

/**
 * 终端下方的命令栏：外观、历史、输入框、发送；右边是连接状态、搜索、连接设置、底栏开关。发到全部会话在底栏的「命令」页。
 * 输入框是能长高的多行框（所有者 2026-12-08 选的方案 B）：回车发送整段，Shift+回车换行，粘贴多行原样保留；
 * 随内容长高，最高到主窗口高度的一半左右（core/command-bar.ts 的 commandBoxMaxHeight），再多出现滚动条
 */
export function CommandBar(props: Props) {
  const { draft, onDraft, lookOpen, onToggleLook, onSend, status } = props;
  const [cmd, setCmdState] = useState(draft);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const history = useStore(historyStore);
  const historyList = useMemo(() => historyItems(history), [history]);
  const dialogs = useDialogs();
  // 并排时一个窗口里有两个命令栏，输入框的 id 不能写死
  const inputId = useId();

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  const setCmd = (text: string) => {
    setCmdState(text);
    onDraft(text);
  };

  // 输入框随内容长高：先回到一行高，量出内容要多高，再按上限截住，超出的部分滚动
  const fitInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    // 量的时候先缩回一行，滚到哪里要记住，不然到了上限以后每打一个字都可能跳
    const top = el.scrollTop;
    el.style.height = '';
    // 空的时候只显示一行：长的占位文字不撑高
    if (!el.value) return;
    const bar = el.parentElement;
    const section = el.closest('.term-section');
    const oneLine = el.offsetHeight;
    const max = commandBoxMaxHeight(
      window.innerHeight,
      section ? section.clientHeight : Infinity,
      bar ? bar.offsetHeight - oneLine : 0,
      oneLine,
    );
    const want = el.scrollHeight + (el.offsetHeight - el.clientHeight);
    if (want > oneLine) el.style.height = `${Math.min(want, max)}px`;
    el.scrollTop = top;
  }, []);

  useLayoutEffect(fitInput, [cmd, fitInput]);

  // 窗口大小、底栏高度变了，上限跟着变
  useEffect(() => {
    const section = inputRef.current?.closest('.term-section');
    const ro = new ResizeObserver(() => fitInput());
    if (section) ro.observe(section);
    window.addEventListener('resize', fitInput);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fitInput);
    };
  }, [fitInput]);

  // 提示放在输入框旁边：放进占位文字的话，输入框里有字时看不到
  const flash = (text: string) => {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2400);
  };

  const send = () => {
    const text = commandBarText(cmd);
    if (!text) return;
    if (!onSend(text)) {
      flash('当前会话未连接，命令未发送');
      return;
    }
    setCmd('');
  };

  /** 焦点回到输入框，光标放到最后 */
  const focusInput = () => {
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };

  return (
    <div className="cmdbar">
      {/* 并排后这一块窄时只显示图标（styles/terminal.css 的容器查询），名字靠 title */}
      <button type="button" className="btn cmdbar__iconable" onClick={onToggleLook} aria-expanded={lookOpen} title="终端外观">
        <PaletteIcon size={13} />
        <span className="cmdbar__label">外观</span>
      </button>
      <Dropdown
        direction="up"
        panel={(close) => (
          <HistoryMenu
            items={historyList}
            onClose={close}
            onEscape={focusInput}
            onPick={(c) => {
              // 原始全文放回输入框，多行的保留换行
              setCmd(historyText(c));
              focusInput();
            }}
            onClear={() =>
              void dialogs
                .confirm({ title: '清空历史命令', message: '确定要清空全部历史命令吗？', okText: '清空', danger: true })
                .then((ok) => ok && clearHistory())
            }
          />
        )}
        trigger={(p) => (
          <button type="button" className="btn cmdbar__iconable" title="历史命令" {...p}>
            <HistoryIcon size={13} className="cmdbar__narrow-icon" />
            <span className="cmdbar__label">历史 ▾</span>
          </button>
        )}
      />
      <label htmlFor={inputId} className="sr-only">
        命令
      </label>
      <textarea
        id={inputId}
        ref={inputRef}
        rows={1}
        className="field cmdbar__input mono"
        value={cmd}
        placeholder={`输入命令后按回车键发送到当前会话，按 ${shiftEnterLabel()} 换行`}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setCmd(e.target.value)}
        onKeyDown={(e) => {
          // 输入法用回车上屏时不发送；Shift+回车换行（文本框本来的行为）
          if (e.key === 'Enter' && !e.shiftKey && !isImeKey(e.nativeEvent)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <span role="status" className="cmds__flash cmds__flash--fail cmdbar__flash">
        {notice}
      </span>
      <button type="button" className="btn btn-primary" onClick={send} disabled={status !== 'connected'}>
        发送
      </button>
      <CommandBarTools {...props} />
    </div>
  );
}

/**
 * 右边的图标按钮，顺序照 FinalShell；并排时多一个「并排显示」。并排后这一块很窄时，这几个收进「⋯」菜单，一项不少
 */
function CommandBarTools({ status, onToggleConnection, findOpen, onToggleFind, onEditConnection, bottomOpen, onToggleBottom, split }: Props) {
  const busy = status === 'connecting';
  const openSplit = (el: Element | null) => {
    if (split && el) split.onOpen(el.getBoundingClientRect());
  };
  const more: MenuItem[] = [
    { label: status === 'connected' ? '断开连接' : '重新连接', disabled: busy, onSelect: onToggleConnection },
    { label: findOpen ? '关闭搜索' : '搜索…', hint: shortcutLabel('f'), onSelect: onToggleFind },
    ...(split
      ? [{ label: '并排显示…', onSelect: () => openSplit(document.querySelector(`[data-more-for="${split.id}"]`)) } as MenuItem]
      : []),
    { label: '连接设置', disabled: !onEditConnection, onSelect: () => onEditConnection?.() },
    { label: bottomOpen ? '隐藏底栏' : '显示底栏', onSelect: onToggleBottom },
  ];
  return (
    <div className="cmdbar__tools">
      <span className="cmdbar__sep" aria-hidden="true" />
      {/* 连接中也要能看到提示，所以不用 disabled（禁用的按钮不出提示），点了不响应 */}
      <button
        type="button"
        className={`cmdbar__tool cmdbar__bolt cmdbar__bolt--${status}`}
        aria-label={BOLT_TITLES[status]}
        aria-disabled={busy || undefined}
        title={BOLT_TITLES[status]}
        onClick={() => !busy && onToggleConnection()}
      >
        <BoltIcon size={14} />
      </button>
      <button
        type="button"
        className={`cmdbar__tool${findOpen ? ' cmdbar__tool--on' : ''}`}
        aria-label="搜索终端内容"
        aria-pressed={findOpen}
        title={`搜索（${shortcutLabel('f')}）`}
        onClick={onToggleFind}
      >
        <SearchIcon size={14} />
      </button>
      {split && (
        <button
          type="button"
          className={`cmdbar__tool${split.paired ? ' cmdbar__tool--on' : ''}`}
          aria-label="并排显示"
          aria-pressed={split.paired}
          aria-haspopup="menu"
          title="并排显示"
          data-split-btn={split.id}
          onClick={(e) => openSplit(e.currentTarget)}
        >
          <SplitIcon size={14} />
        </button>
      )}
      <button
        type="button"
        className="cmdbar__tool"
        aria-label="连接设置"
        title="连接设置"
        disabled={!onEditConnection}
        onClick={() => onEditConnection?.()}
      >
        <GearIcon size={14} />
      </button>
      <button
        type="button"
        className="cmdbar__tool"
        aria-label={bottomOpen ? '隐藏底栏' : '显示底栏'}
        aria-expanded={bottomOpen}
        title={bottomOpen ? '隐藏底栏' : '显示底栏'}
        onClick={onToggleBottom}
      >
        {bottomOpen ? <DownIcon size={14} /> : <UpIcon size={14} />}
      </button>
      <Dropdown
        direction="up"
        align="right"
        ariaLabel="更多操作"
        items={more}
        trigger={(p) => (
          <button type="button" className="cmdbar__tool cmdbar__more" aria-label="更多操作" title="更多操作" data-more-for={split?.id} {...p}>
            <MoreIcon size={14} />
          </button>
        )}
      />
    </div>
  );
}
