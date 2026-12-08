import { describe, expect, it } from 'vitest';
import { commandBarText } from '../command-bar';
import { filterCommands, historyLine, historyText, recentCommands, type HistoryEntry } from '../history-store';

const entry = (cmd: string, at: number): HistoryEntry => ({ id: `his_${at}`, at, cmd, target: 'web-01' });

describe('历史菜单列出的命令', () => {
  it('去重，最近的在前，不再只列 15 条', () => {
    const list = Array.from({ length: 40 }, (_, i) => entry(`echo ${40 - i}`, 40 - i));
    list.splice(3, 0, entry('echo 40', 1));
    const out = recentCommands(list);
    expect(out).toHaveLength(40);
    expect(out[0]).toBe('echo 40');
    expect(out.at(-1)).toBe('echo 1');
  });
});

describe('历史菜单的搜索', () => {
  const commands = ['docker ps -a', 'tail -f /var/log/nginx/error.log', 'systemctl restart nginx', 'cd /opt\rgit pull'];

  it('不区分大小写，按子串匹配', () => {
    expect(filterCommands(commands, 'NGINX')).toEqual(['tail -f /var/log/nginx/error.log', 'systemctl restart nginx']);
    expect(filterCommands(commands, 'ps -')).toEqual(['docker ps -a']);
  });

  it('匹配多行命令的任意一行', () => {
    expect(filterCommands(commands, 'git pull')).toEqual(['cd /opt\rgit pull']);
  });

  it('搜索词为空或只有空格时全部列出；首尾空格不算', () => {
    expect(filterCommands(commands, '')).toEqual(commands);
    expect(filterCommands(commands, '   ')).toEqual(commands);
    expect(filterCommands(commands, ' docker ')).toEqual(['docker ps -a']);
  });

  it('没有匹配时为空', () => {
    expect(filterCommands(commands, 'kubectl')).toEqual([]);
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
