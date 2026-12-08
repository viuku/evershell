import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { filterCommands, historyLine, historyText } from '../../core/history-store';
import { isImeKey } from '../../core/platform';
import { markTruncated } from '../common/Menu';

interface Props {
  /** 去重后的全部历史命令，最近的在前（core/history-store.ts 的 recentCommands） */
  commands: string[];
  /** 选中一条：给的是原始全文 */
  onPick(cmd: string): void;
  /** 「清空历史…」：菜单已经关了，由调用方弹确认框 */
  onClear(): void;
  /** 关掉菜单（Dropdown 给的 close） */
  onClose(): void;
  /** 按 Esc 关掉菜单之后 */
  onEscape(): void;
}

/**
 * 命令栏「历史 ▾」弹出的内容（所有者 2026-12-08 选的方案 B）：顶部搜索框，中间是可滚动的全部历史，底部「清空历史…」。
 * 焦点一直在搜索框里，边打字边筛；↑↓ 在结果里移动、回车选中、Esc 关闭（aria-activedescendant 标出当前项）。
 * 每行用 historyLine 显示成一行，放不下省略，将指针悬停在该项上可看到完整命令
 */
export function HistoryMenu({ commands, onPick, onClear, onClose, onEscape }: Props) {
  const [query, setQuery] = useState('');
  /** 当前项是第几条；-1 表示没有（鼠标移到了「清空历史…」上） */
  const [active, setActive] = useState(0);
  const shown = useMemo(() => filterCommands(commands, query), [commands, query]);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 按键移动当前项时才把它滚进视野；鼠标指着的本来就看得见 */
  const byKey = useRef(false);
  /** 上次鼠标的位置：列表滚动时浏览器也会补发鼠标事件，位置没变的不算移动 */
  const pointer = useRef({ x: -1, y: -1 });

  useEffect(() => {
    (inputRef.current ?? rootRef.current)?.focus();
  }, []);

  useLayoutEffect(() => {
    const items = listRef.current?.children;
    if (!items) return;
    // 悬停提示里多行命令分行显示
    shown.forEach((c, i) => markTruncated((items[i] as HTMLElement | undefined) ?? null, historyText(c)));
  });

  useLayoutEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    (listRef.current?.children[active] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const pick = (cmd: string) => {
    onClose();
    onPick(cmd);
  };

  const move = (dir: 1 | -1) => {
    if (shown.length === 0) return;
    byKey.current = true;
    setActive((i) => (i < 0 ? (dir === 1 ? 0 : shown.length - 1) : (i + dir + shown.length) % shown.length));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      onEscape();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      move(e.key === 'ArrowDown' ? 1 : -1);
    }
  };

  if (commands.length === 0)
    return (
      <div ref={rootRef} className="menu histmenu--empty" role="dialog" aria-label="历史命令" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="menu__label">暂无历史命令</div>
      </div>
    );

  const current = active >= 0 && active < shown.length ? active : -1;

  return (
    <div className="menu histmenu" role="dialog" aria-label="历史命令" onKeyDown={onKeyDown}>
      <input
        ref={inputRef}
        className="field histmenu__search"
        value={query}
        placeholder="搜索历史命令"
        aria-label="搜索历史命令"
        role="combobox"
        aria-expanded
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          if (listRef.current) listRef.current.scrollTop = 0;
        }}
        onKeyDown={(e) => {
          // 输入法用回车上屏时不选
          if (e.key !== 'Enter' || isImeKey(e.nativeEvent)) return;
          e.preventDefault();
          const cmd = shown[current];
          if (cmd !== undefined) pick(cmd);
        }}
      />
      {shown.length === 0 ? (
        <div className="menu__label histmenu__none">无匹配的历史命令</div>
      ) : (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="历史命令"
          className="histmenu__list"
          onMouseMove={(e) => {
            if (e.clientX === pointer.current.x && e.clientY === pointer.current.y) return;
            pointer.current = { x: e.clientX, y: e.clientY };
            const row = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
            if (row) setActive(Number(row.dataset.index));
          }}
        >
          {shown.map((c, i) => (
            <div
              key={c}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              data-index={i}
              className={`histmenu__item${i === current ? ' histmenu__item--on' : ''}`}
              // 焦点留在搜索框里
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(c)}
            >
              <span className="menu__text">{historyLine(c)}</span>
            </div>
          ))}
        </div>
      )}
      <div role="separator" className="menu__sep" />
      <button
        type="button"
        className="menu__item histmenu__clear"
        onMouseEnter={() => setActive(-1)}
        onClick={() => {
          onClose();
          onClear();
        }}
      >
        <span className="menu__text">清空历史…</span>
      </button>
    </div>
  );
}
