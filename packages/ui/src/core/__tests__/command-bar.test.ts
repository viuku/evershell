import { describe, expect, it } from 'vitest';
import { commandBarText, commandBoxMaxHeight, TERMINAL_KEEP } from '../command-bar';
import { shiftEnterLabel } from '../platform';

describe('命令栏发出去的文字', () => {
  it('多行和命令编辑器一样：换行统一成回车、去掉首尾空行，不再用「; 」连成一行', () => {
    expect(commandBarText('cd /var/www/app\ngit pull\r\nnpm run build\n')).toBe('cd /var/www/app\rgit pull\rnpm run build');
    expect(commandBarText('\n\ncat <<EOF\nhello\nEOF\n\n')).toBe('cat <<EOF\rhello\rEOF');
  });

  it('续行、缩进、中间的空行原样保留', () => {
    expect(commandBarText('docker run \\\n  -d nginx')).toBe('docker run \\\r  -d nginx');
    expect(commandBarText('if true; then\n  echo hi\n\nfi')).toBe('if true; then\r  echo hi\r\rfi');
  });

  it('单行命令照旧去掉首尾空格；只有空格、空行时为空', () => {
    expect(commandBarText('  ls -la  ')).toBe('ls -la');
    expect(commandBarText('   ')).toBe('');
    expect(commandBarText('\n \n')).toBe('');
  });
});

describe('命令栏输入框最高多高', () => {
  it('不超过主窗口高度的一半', () => {
    expect(commandBoxMaxHeight(800, 2000, 10, 22)).toBe(400);
    expect(commandBoxMaxHeight(801, 2000, 10, 22)).toBe(400);
  });

  it('终端区矮时给终端留出 TERMINAL_KEEP', () => {
    expect(commandBoxMaxHeight(800, 300, 10, 22)).toBe(300 - TERMINAL_KEEP - 10);
  });

  it('再矮也有一行高', () => {
    expect(commandBoxMaxHeight(800, 100, 10, 22)).toBe(22);
  });
});

describe('Shift+回车的写法', () => {
  it('Mac 用符号，其他系统写 Shift+Enter', () => {
    expect(shiftEnterLabel(true)).toBe('⇧⏎');
    expect(shiftEnterLabel(false)).toBe('Shift+Enter');
  });
});
