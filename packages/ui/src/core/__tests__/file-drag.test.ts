import { describe, expect, it } from 'vitest';
import type { FileDragPayload, FileEntry } from '../../types';
import { dragLabel as moveDragLabel } from '../file-clipboard';
import { copyRoute, dragLabel, serverKey, SOURCE_GONE } from '../file-drag';

const entry = (name: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name,
  kind,
  size: 1,
  mtime: 0,
  perm: '-rw-r--r--',
  owner: 'root',
  group: 'root',
});

const payload = (dir: string, ...names: string[]): FileDragPayload => ({
  ref: 's1',
  server: 'web-01',
  hostKey: 'web-01:22:root',
  dir,
  entries: names.map((n) => entry(n)),
});

describe('跨服务器复制的文字（docs/specs/tab-windows.md）', () => {
  it('copyRoute：传输列表的路线「源连接名:源目录 → 目标连接名:目标目录」', () => {
    expect(copyRoute(payload('/var/log', 'a'), { server: 'db-02' }, '/backup')).toBe('web-01:/var/log → db-02:/backup');
    // 目标目录按远程路径的规则整理
    expect(copyRoute(payload('/', 'a'), { server: 'db-02' }, '/backup/./x/')).toBe('web-01:/ → db-02:/backup/x');
  });

  it('dragLabel：和文件区内拖动移动的标签一样，一项写名字，多项写「名称 等 N 项」', () => {
    const one = [entry('nginx.conf')];
    const many = [entry('logs', 'dir'), entry('a.txt'), entry('b.txt')];
    expect(dragLabel(one)).toBe('nginx.conf');
    expect(dragLabel(many)).toBe('logs 等 3 项');
    expect(dragLabel(many)).toBe(moveDragLabel(many));
  });

  it('serverKey：host:port:user，主机名不分大小写', () => {
    expect(serverKey('Web-01.Example.com', 22, 'root')).toBe('web-01.example.com:22:root');
    expect(serverKey('10.0.0.5', 2222, 'deploy')).toBe('10.0.0.5:2222:deploy');
  });

  it('源会话断开时的原因照文案表', () => {
    expect(SOURCE_GONE).toBe('源服务器的连接已断开');
  });
});
