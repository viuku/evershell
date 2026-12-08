import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { AiAccessActions, AiHelperPath } from '../../core/ai-link';
import {
  AI_SETTINGS_READ_ONLY_HINT,
  aiAccessPrompt,
  aiCollapsedStore,
  aiLogKeys,
  aiServerTree,
  enableErrorText,
  flattenAiTree,
  formatAiLogTime,
  toggleAiCollapsed,
  type AiTreeRow,
} from '../../core/ai-setup';
import { aiLogStore, aiSettingsStore, clearAiLog, type AiLogEntry } from '../../core/ai-store';
import { hostsStore } from '../../core/hosts-store';
import { isImeKey } from '../../core/platform';
import { useStore } from '../../core/store';
import { useDialogs } from '../common/Dialogs';
import { DisclosureIcon, FolderFillIcon, ServerIcon } from '../common/Icons';
import { Segmented } from '../common/Segmented';
import { Switch } from '../common/Switch';

// 「AI 接入」的内容（设计稿第 4 节，规格 docs/specs/ai-channel.md「界面」）：「设置」页有总开关、接入提示词、可使用的服务器，
// 「操作记录」页有记录和「清空」。主窗口里的弹窗（AiAccessDialog）和桌面端的独立窗口（AiAccessApp）共用，只是外面一层不同。
// 开关、勾选交给 AiAccessActions（core/ai-link.ts），文字、树和收起状态在 core/ai-setup.ts，这里只管显示。

type Page = 'settings' | 'log';

/** 复制按钮变成「已复制」的时长 */
const COPIED_MS = 1500;

/** 两页的分段控件 + 当前页；外面是弹窗（Modal）或独立窗口的一层 flex 竖排容器 */
export function AiAccessContent({ actions }: { actions: AiAccessActions }) {
  const [page, setPage] = useState<Page>('settings');
  return (
    <>
      <div className="ai-access__mode">
        <Segmented<Page>
          ariaLabel="AI 接入"
          options={[
            { id: 'settings', label: '设置' },
            { id: 'log', label: '操作记录' },
          ]}
          value={page}
          onChange={setPage}
        />
      </div>
      {page === 'settings' ? <SettingsPage actions={actions} /> : <LogPage />}
    </>
  );
}

/** 「复制」按钮的状态：成功后显示「已复制」一会儿 */
function useCopied(): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const mark = () => {
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return [copied, mark];
}

// ---------- 设置 ----------

function SettingsPage({ actions }: { actions: AiAccessActions }) {
  const state = useStore(actions.state);
  const settings = useStore(aiSettingsStore);
  const readOnly = aiSettingsStore.readOnly;
  const labelId = useId();
  const off = !settings.enabled;

  return (
    <div className="ai-access__panel ai-access__settings scroll" role="tabpanel">
      {readOnly && <p className="ai-access__readonly">{AI_SETTINGS_READ_ONLY_HINT}</p>}
      <div className="ai-blk">
        <div className="ai-blk__switch">
          <div className="ai-blk__text">
            <p className="ai-blk__title" id={labelId}>
              允许 AI 使用服务器
            </p>
            <p className="ai-blk__desc">开启后，本机的 AI 客户端可通过 EverShell 在服务器上执行命令。密码和私钥不会提供给 AI。</p>
            {state?.enableError && (
              <p role="alert" className="ai-blk__error">
                {enableErrorText(state.enableError)}
              </p>
            )}
          </div>
          <Switch
            checked={settings.enabled}
            disabled={!state || state.switching || readOnly}
            labelledBy={labelId}
            onChange={(on) => actions.setEnabled(on)}
          />
        </div>
      </div>
      {/* 总开关关着时下面两块变淡、不可操作；fieldset 关掉里面所有的按钮和复选框 */}
      <fieldset className={`ai-access__rest${off ? ' ai-access__rest--off' : ''}`} disabled={off}>
        <PromptBlock actions={actions} />
        <ServersBlock actions={actions} readOnly={readOnly} />
      </fieldset>
    </div>
  );
}

function PromptBlock({ actions }: { actions: AiAccessActions }) {
  const titleId = useId();
  const helper: AiHelperPath = useStore(actions.state)?.helper ?? { state: 'loading' };
  const text = helper.state === 'ok' ? aiAccessPrompt(helper.path) : null;
  const shown =
    helper.state === 'loading' ? '正在读取…' : helper.state === 'error' ? `无法读取程序位置：${helper.reason}` : (text ?? '');

  const ref = useRef<HTMLTextAreaElement>(null);
  const [copied, markCopied] = useCopied();
  // 复制同文件区的「复制路径」用剪贴板接口；写不进去时选中框里的文字，可以自己按快捷键复制
  const copy = async () => {
    if (text === null) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      ref.current?.focus();
      ref.current?.select();
      return;
    }
    markCopied();
  };

  return (
    <div className="ai-blk">
      <div className="ai-blk__line">
        <p className="ai-blk__title" id={titleId}>
          接入提示词
        </p>
        <button type="button" className="btn btn--xs ai-prompt__copy" disabled={text === null} onClick={() => void copy()}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <p className="ai-blk__desc">将以下提示词发送给 AI，由 AI 完成接入。</p>
      <textarea
        ref={ref}
        readOnly
        aria-labelledby={titleId}
        spellCheck={false}
        className={`ai-prompt mono scroll${helper.state === 'error' ? ' ai-prompt--error' : text === null ? ' ai-prompt--loading' : ''}`}
        value={shown}
      />
    </div>
  );
}

function ServersBlock({ actions, readOnly }: { actions: AiAccessActions; readOnly: boolean }) {
  const settings = useStore(aiSettingsStore);
  const hosts = useStore(hostsStore);
  /** 收起的文件夹，记在本机，下次打开照旧 */
  const collapsedIds = useStore(aiCollapsedStore);
  const rows = flattenAiTree(aiServerTree(hosts, settings), new Set(collapsedIds));

  return (
    <div className="ai-blk ai-access__servers">
      <p className="ai-blk__title">可使用的服务器</p>
      <p className="ai-blk__desc">默认全部允许。取消勾选的服务器或文件夹不会出现在 AI 的服务器列表中。</p>
      <div className="ai-srvlist scroll">
        {rows.length === 0 ? (
          <div className="ai-srvlist__empty">暂无服务器</div>
        ) : (
          rows.map((r) => (
            <TreeRow
              key={`${r.node.kind}:${r.node.id}`}
              row={r}
              actions={actions}
              readOnly={readOnly}
              onToggle={(id) => toggleAiCollapsed(id)}
            />
          ))
        )}
      </div>
    </div>
  );
}

/** 一行：缩进 + 展开箭头（文件夹才有）+ 复选框 + 图标 + 名称。整行是 label，单击箭头以外的地方等同于单击复选框 */
function TreeRow({
  row,
  actions,
  readOnly,
  onToggle,
}: {
  row: AiTreeRow;
  actions: AiAccessActions;
  readOnly: boolean;
  onToggle(id: string): void;
}) {
  const { node, depth, open } = row;
  const boxId = useId();
  const nameId = useId();
  const box = useRef<HTMLInputElement>(null);
  const mixed = node.kind === 'folder' && node.state === 'mixed';
  const checked = node.kind === 'folder' ? node.state === 'on' : node.allowed;
  useEffect(() => {
    if (box.current) box.current.indeterminate = mixed;
  }, [mixed]);
  const onChange = () => {
    // 文件夹：勾选的改为不允许，不勾或半选的改为允许
    if (node.kind === 'folder') actions.setFolderAllowed(node.id, node.state !== 'on');
    else actions.setServerAllowed(node.id, !node.allowed);
  };

  return (
    <label className="ai-srv" htmlFor={boxId} style={{ paddingLeft: 8 + depth * 18 }}>
      {node.kind === 'folder' ? (
        <button
          type="button"
          className="ai-srv__disclosure"
          aria-expanded={open}
          aria-label={open ? `收起「${node.name}」` : `展开「${node.name}」`}
          onClick={(e) => {
            // 只展开 / 收起，不带动复选框
            e.preventDefault();
            onToggle(node.id);
          }}
        >
          <DisclosureIcon open={open} />
        </button>
      ) : (
        <span className="ai-srv__disclosure" />
      )}
      <input
        ref={box}
        id={boxId}
        type="checkbox"
        checked={checked}
        aria-labelledby={nameId}
        disabled={readOnly}
        onChange={onChange}
      />
      {node.kind === 'folder' ? (
        <FolderFillIcon size={16} className="ai-srv__icon" />
      ) : (
        <ServerIcon size={16} fill="var(--server)" className="ai-srv__icon" />
      )}
      <span className="ai-srv__name" id={nameId}>
        {node.name}
      </span>
    </label>
  );
}

// ---------- 操作记录 ----------

function LogPage() {
  const { entries } = useStore(aiLogStore);
  const dialogs = useDialogs();
  /** 展开着的记录（aiLogKeys 的标识）；只放在内存里，同一时刻可以展开好几条 */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const keys = aiLogKeys(entries);
  const toggle = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const clear = async () => {
    // 同「清空历史命令」：先确认
    const ok = await dialogs.confirm({ title: '清空操作记录', message: '确定要清空操作记录吗？', okText: '清空', danger: true });
    if (ok) clearAiLog();
  };
  return (
    <div className="ai-access__panel" role="tabpanel">
      <div className="ai-log__top">
        <span className="ai-log__note">仅保存在本机，最多保留 300 条，不记录命令输出。</span>
        <button type="button" className="btn btn--xs" disabled={entries.length === 0 || aiLogStore.readOnly} onClick={() => void clear()}>
          清空
        </button>
      </div>
      <div className="ai-log" role="table" aria-label="操作记录">
        <div className="ai-log__row ai-log__head" role="row">
          <span />
          <span role="columnheader">时间</span>
          <span role="columnheader">服务器</span>
          <span role="columnheader">操作</span>
        </div>
        {entries.length === 0 ? (
          <div className="ai-log__empty">暂无操作记录</div>
        ) : (
          <div className="ai-log__body scroll" role="rowgroup">
            {entries.map((e, i) => {
              const key = keys[i] ?? String(i);
              return <LogRow key={key} entry={e} open={expanded.has(key)} onToggle={() => toggle(key)} />;
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** 拖着鼠标选了这一行里的字：松手时的单击不当作展开 / 收起 */
function selectingIn(el: HTMLElement): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && sel.toString() !== '' && !!sel.anchorNode && el.contains(sel.anchorNode);
}

/**
 * 一条记录：没展开时操作文字单行省略；单击（或聚焦后按回车、空格）在下面展开全文，再单击收起。
 * 展开的全文保留换行、自动折行，过长时在这一行里上下滚动，右上角「复制」
 */
function LogRow({ entry, open, onToggle }: { entry: AiLogEntry; open: boolean; onToggle(): void }) {
  const fullId = useId();
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (selectingIn(e.currentTarget)) return;
    onToggle();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || isImeKey(e.nativeEvent) || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    onToggle();
  };
  return (
    <div className={`ai-log__item${open ? ' ai-log__item--open' : ''}`}>
      <div
        className="ai-log__row ai-log__line"
        role="row"
        tabIndex={0}
        aria-expanded={open}
        aria-controls={open ? fullId : undefined}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <span className="ai-log__arrow" aria-hidden="true">
          <DisclosureIcon open={open} />
        </span>
        <span role="cell" className="ai-log__time">
          {formatAiLogTime(entry.t)}
        </span>
        <span role="cell" className="ai-log__server">
          {entry.serverName}
        </span>
        <span role="cell" className="ai-log__op mono">
          {entry.text}
        </span>
      </div>
      {open && <LogFull id={fullId} text={entry.text} />}
    </div>
  );
}

function LogFull({ id, text }: { id: string; text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, markCopied] = useCopied();
  // 同提示词框的「复制」：写不进剪贴板时选中全文，可以自己按快捷键复制
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (ref.current) window.getSelection()?.selectAllChildren(ref.current);
      return;
    }
    markCopied();
  };
  return (
    <div className="ai-log__full">
      <pre ref={ref} id={id} className="ai-log__text mono scroll">
        {text}
      </pre>
      <button type="button" className="btn btn--xs ai-log__copy" onClick={() => void copy()}>
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  );
}
