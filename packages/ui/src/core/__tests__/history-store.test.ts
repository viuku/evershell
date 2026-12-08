import { describe, expect, it } from 'vitest';
import { commandBarText } from '../command-bar';
import {
  HISTORY_AI_MAX,
  HISTORY_MAX,
  capHistory,
  filterCommands,
  historyItems,
  historyLine,
  historyText,
  type HistoryEntry,
} from '../history-store';

const entry = (cmd: string, at: number, by?: 'ai'): HistoryEntry => ({ id: `his_${at}`, at, cmd, target: 'web-01', ...(by ? { by } : {}) });

describe('历史菜单列出的命令', () => {
  it('按执行顺序、最近的在前；同一条命令执行几次就列几行（所有者 2026-12-08 定）', () => {
    const list = [entry('ls', 5), entry('df -h', 4), entry('ls', 3), entry('ls', 2, 'ai'), entry('uptime', 1)];
    expect(historyItems(list)).toEqual([
      { id: 'his_5', cmd: 'ls', ai: false },
      { id: 'his_4', cmd: 'df -h', ai: false },
      { id: 'his_3', cmd: 'ls', ai: false },
      { id: 'his_2', cmd: 'ls', ai: true },
      { id: 'his_1', cmd: 'uptime', ai: false },
    ]);
  });

  it('同一个 id 只列一次；by 不是 ai 的当作用户自己的', () => {
    const odd = { ...entry('top', 2), by: 'robot' } as unknown as HistoryEntry;
    expect(historyItems([entry('ls', 3), entry('ls', 3), odd])).toEqual([
      { id: 'his_3', cmd: 'ls', ai: false },
      { id: 'his_2', cmd: 'top', ai: false },
    ]);
  });
});

describe('历史条数上限', () => {
  it('用户自己的最多 300 条，AI 执行的另算最多 100 条，各留最新的', () => {
    expect(HISTORY_MAX).toBe(300);
    expect(HISTORY_AI_MAX).toBe(100);
    // 从新到旧：AI 的 150 条夹在用户的 400 条中间
    const list = [
      ...Array.from({ length: 200 }, (_, i) => entry(`own ${i}`, 10_000 - i)),
      ...Array.from({ length: 150 }, (_, i) => entry(`ai ${i}`, 5_000 - i, 'ai')),
      ...Array.from({ length: 200 }, (_, i) => entry(`own ${200 + i}`, 1_000 - i)),
    ];
    const kept = capHistory(list);
    const own = kept.filter((h) => !h.by);
    const ai = kept.filter((h) => h.by === 'ai');
    expect(own).toHaveLength(300);
    expect(own.at(-1)?.cmd).toBe('own 299');
    expect(ai).toHaveLength(100);
    expect(ai.at(-1)?.cmd).toBe('ai 99');
    // 顺序不变
    expect(kept.map((h) => h.at)).toEqual([...kept].sort((a, b) => b.at - a.at).map((h) => h.at));
  });

  it('AI 执行得再多也不挤掉用户自己的', () => {
    const list = [...Array.from({ length: 500 }, (_, i) => entry(`ai ${i}`, 10_000 - i, 'ai')), entry('own', 1)];
    const kept = capHistory(list);
    expect(kept).toHaveLength(101);
    expect(kept.at(-1)?.cmd).toBe('own');
  });
});

describe('历史菜单的搜索', () => {
  const items = ['docker ps -a', 'tail -f /var/log/nginx/error.log', 'systemctl restart nginx', 'cd /opt\rgit pull'].map((cmd, i) => ({
    id: `h${i}`,
    cmd,
    ai: false,
  }));
  const cmds = (list: { cmd: string }[]) => list.map((h) => h.cmd);

  it('不区分大小写，按子串匹配', () => {
    expect(cmds(filterCommands(items, 'NGINX'))).toEqual(['tail -f /var/log/nginx/error.log', 'systemctl restart nginx']);
    expect(cmds(filterCommands(items, 'ps -'))).toEqual(['docker ps -a']);
  });

  it('匹配多行命令的任意一行', () => {
    expect(cmds(filterCommands(items, 'git pull'))).toEqual(['cd /opt\rgit pull']);
  });

  it('搜索词为空或只有空格时全部列出；首尾空格不算', () => {
    expect(filterCommands(items, '')).toEqual(items);
    expect(filterCommands(items, '   ')).toEqual(items);
    expect(cmds(filterCommands(items, ' docker '))).toEqual(['docker ps -a']);
  });

  it('没有匹配时为空', () => {
    expect(filterCommands(items, 'kubectl')).toEqual([]);
  });
});

describe('选中历史后放回输入框的文字', () => {
  it('多行命令保留换行，不用「; 」拼成一行', () => {
    const typed = 'cd /var/www/app\ngit pull\nnpm run build';
    // 发出去时存进历史的是 commandBarText 转过的（行与行之间是回车）
    const stored = commandBarText(typed);
    expect(historyText(stored)).toBe(typed);
    expect(historyText('a\r\nb')).toBe('a\nb');
  });

  it('单行命令原样放回', () => {
    expect(historyText('ls -la; pwd')).toBe('ls -la; pwd');
  });

  it('菜单里每行的显示仍是一行', () => {
    expect(historyLine('cd /opt\rgit pull\r\rmake')).toBe('cd /opt; git pull; make');
  });
});
