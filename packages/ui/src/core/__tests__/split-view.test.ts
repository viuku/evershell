import { describe, expect, it } from 'vitest';
import type { SessionInfo, TabInfo, TabPair } from '../session-manager';
import { clampPaneRatio, RDP_NO_SPLIT, splitMenu, type SplitEntry } from '../split-view';
import { dropTargets } from '../tab-list';

// 终端分屏的纯函数（docs/specs/split-view.md）

function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    serverId: null,
    name: id,
    host: `${id}.example`,
    port: 22,
    user: 'root',
    status: 'connected',
    fingerprint: null,
    error: null,
    exitCode: null,
    cols: 80,
    rows: 24,
    cwd: null,
    cancelled: false,
    termType: 'xterm-256color',
    encoding: 'UTF-8',
    ai: null,
    altScreen: false,
    kind: 'ssh',
    rdp: null,
    legacy: [],
    ...over,
  };
}

const tab = (s: SessionInfo | null, id = s?.id ?? 'new'): TabInfo => ({ id, session: s, info: null });
const labels = (entries: SplitEntry[]) => entries.map((e) => (e.type === 'separator' ? '-' : e.label));

describe('「并排显示」列表', () => {
  const web = tab(session('web'));
  const db = tab(session('db'));
  const api = tab(session('api', { ai: { client: 'Claude' } }));
  const win = tab(session('win', { kind: 'rdp' }));
  const info: TabInfo = { id: 'i1', session: web.session, info: 'procs' };
  const blank = tab(null, 'n1');

  it('没并排：能放到右边的标签（含 AI 标签页，远程桌面灰着写原因），再是复制当前会话并排、连接其他服务器…', () => {
    const entries = splitMenu([web, info, db, api, win, blank], [], 'web');
    expect(labels(entries)).toEqual(['在右侧并排显示', 'db', 'api', 'win', '-', '复制当前会话并排', '连接其他服务器…']);
    const pick = (l: string) => entries.find((e) => e.type !== 'separator' && e.type !== 'label' && e.label === l) as Extract<SplitEntry, { action: unknown }>;
    expect(pick('db')).toMatchObject({ hint: 'db.example', action: { kind: 'with', tabId: 'db' } });
    expect(pick('win')).toMatchObject({ hint: RDP_NO_SPLIT, disabled: true, action: null });
    expect(pick('复制当前会话并排').action).toEqual({ kind: 'duplicate' });
    expect(pick('连接其他服务器…').action).toEqual({ kind: 'connect' });
  });

  it('已经在并排里的标签不列；一个都没有时写「暂无可并排的标签」', () => {
    const pairs: TabPair[] = [{ left: 'db', right: 'api', ratio: 0.5 }];
    expect(labels(splitMenu([web, db, api], pairs, 'web'))).toEqual(['在右侧并排显示', '暂无可并排的标签', '-', '复制当前会话并排', '连接其他服务器…']);
  });

  it('并排中：交换左右位置、取消并排', () => {
    const pairs: TabPair[] = [{ left: 'web', right: 'db', ratio: 0.5 }];
    const entries = splitMenu([web, db], pairs, 'db');
    expect(labels(entries)).toEqual(['交换左右位置', '取消并排']);
  });

  it('远程桌面、信息页、新标签页自己不能并排：列表为空', () => {
    expect(splitMenu([web, win], [], 'win')).toEqual([]);
    expect(splitMenu([web, info], [], 'i1')).toEqual([]);
    expect(splitMenu([web, blank], [], 'n1')).toEqual([]);
  });
});

describe('分隔线的位置', () => {
  it('两块都不窄于 300 像素；放不下两块时平分', () => {
    expect(clampPaneRatio(1000, 0.5)).toBe(0.5);
    expect(clampPaneRatio(1000, 0.1)).toBe(0.3);
    expect(clampPaneRatio(1000, 0.9)).toBe(0.7);
    expect(clampPaneRatio(500, 0.2)).toBe(0.5);
    expect(clampPaneRatio(0, 0.2)).toBe(0.5);
  });
});

describe('小窗放回时能插的位置', () => {
  it('不插进并排的两个中间', () => {
    const tabs = [tab(session('a')), tab(session('b')), tab(session('c'))];
    expect(dropTargets(tabs, {}, [{ left: 'a', right: 'b', ratio: 0.5 }])).toEqual(['a', 'c', null]);
    expect(dropTargets(tabs, {})).toEqual(['a', 'b', 'c', null]);
  });
});
