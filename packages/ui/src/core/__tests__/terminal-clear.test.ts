import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { AI_TIMING, AiShell, installLine, probeLine, tailLines, type AiClock, type RunOutcome } from '../ai-shell';
import { isClearTerminalKey, terminalMenuLabels } from '../platform';
import { clearTerminal, erasesScrollback, keepScrollbackOnClear } from '../terminal-clear';

// 用真 xterm（node 里不 open 也能解析、取缓冲区）

/** Linux 上较新的 clear（ncurses 6.1 起）发的：回到左上角、清屏、清回滚区 */
const LINUX_CLEAR = '\x1b[H\x1b[2J\x1b[3J';
/** Mac 自带的 clear（ncurses 6.0）发的：清回滚区在前 */
const MAC_CLEAR = '\x1b[3J\x1b[H\x1b[2J';

function setup(rows = 5) {
  const term = new Terminal({ cols: 40, rows, scrollback: 100, allowProposedApi: true });
  keepScrollbackOnClear(term);
  const write = (s: string) => new Promise<void>((r) => term.write(s, r));
  const all = () => tailLines(term.buffer.active, 1000);
  const screen = () => {
    const buf = term.buffer.active;
    return Array.from({ length: term.rows }, (_, i) => (buf.getLine(buf.baseY + i)?.translateToString(true) ?? '').trimEnd());
  };
  return { term, write, all, screen };
}

const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

describe('clear 之后之前的内容留在回滚区', () => {
  it('Linux 的 clear：屏幕清空，往上滚还能看到之前的输出', async () => {
    const t = setup();
    await t.write(`${lines(8).join('\r\n')}\r\n$ clear\r\n${LINUX_CLEAR}$ `);
    expect(t.screen()).toEqual(['$', '', '', '', '']);
    expect(t.all()).toEqual([...lines(8), '$ clear', '$']);
  });

  it('Mac 的 clear（清回滚区在清屏前）也一样', async () => {
    const t = setup();
    await t.write(`${lines(8).join('\r\n')}\r\n$ clear\r\n${MAC_CLEAR}$ `);
    expect(t.screen()).toEqual(['$', '', '', '', '']);
    expect(t.all()).toEqual([...lines(8), '$ clear', '$']);
  });

  it('只拦 ESC[3J，别的 ESC[J 照常', () => {
    expect(erasesScrollback([3])).toBe(true);
    expect(erasesScrollback([0])).toBe(false);
    expect(erasesScrollback([1])).toBe(false);
    expect(erasesScrollback([2])).toBe(false);
    expect(erasesScrollback([])).toBe(false);
  });

  it('清到光标后面（ESC[J）、清到光标前面（ESC[1J）不受影响', async () => {
    const t = setup();
    await t.write('aaa\r\nbbb\r\nccc\x1b[2;1H\x1b[J');
    expect(t.screen()).toEqual(['aaa', '', '', '', '']);
    await t.write('\x1b[1;2H\x1b[1J');
    expect(t.screen()).toEqual(['  a', '', '', '', '']);
  });

  it('备用屏幕（vim、htop）上清屏照旧原地清，设了滚动区域也清得干净；回到普通屏幕后内容还在', async () => {
    const t = setup();
    await t.write(`${lines(3, 'shell').join('\r\n')}\r\n`);
    expect(t.term.options.scrollOnEraseInDisplay).toBe(true);
    await t.write(`\x1b[?1049h${lines(5, 'vim').join('\r\n')}`);
    expect(t.term.buffer.active.type).toBe('alternate');
    expect(t.term.options.scrollOnEraseInDisplay).toBe(false);
    // 滚动区域只有 2～4 行：推进回滚区的做法会让第 1、5 行留着
    await t.write('\x1b[2;4r\x1b[H\x1b[2J');
    expect(t.screen()).toEqual(['', '', '', '', '']);
    await t.write('\x1b[r\x1b[?1049l');
    expect(t.term.buffer.active.type).toBe('normal');
    expect(t.term.options.scrollOnEraseInDisplay).toBe(true);
    expect(t.all()).toEqual(lines(3, 'shell'));
  });

  it('reset（ESC c）之后仍然保留', async () => {
    const t = setup();
    await t.write('\x1bc');
    await t.write(`${lines(8).join('\r\n')}\r\n${LINUX_CLEAR}$ `);
    expect(t.all()).toEqual([...lines(8), '$']);
  });
});

describe('清空终端内容', () => {
  it('清掉屏幕和回滚区，只留光标所在的那一行', async () => {
    const t = setup();
    await t.write(`${lines(8).join('\r\n')}\r\n$ ls`);
    expect(clearTerminal(t.term)).toBe(true);
    expect(t.term.buffer.active.length).toBe(t.term.rows);
    expect(t.screen()).toEqual(['$ ls', '', '', '', '']);
    // 之后的输出接着往下写
    await t.write('\r\nfile\r\n$ ');
    expect(t.all()).toEqual(['$ ls', 'file', '$']);
  });

  it('clear 推进回滚区的内容也一起清掉', async () => {
    const t = setup();
    await t.write(`${lines(3).join('\r\n')}\r\n${LINUX_CLEAR}$ `);
    clearTerminal(t.term);
    expect(t.all()).toEqual(['$']);
  });

  it('备用屏幕上不做，全屏程序的界面不动', async () => {
    const t = setup();
    await t.write(`shell\r\n\x1b[?1049h${lines(5, 'htop').join('\r\n')}`);
    expect(clearTerminal(t.term)).toBe(false);
    expect(t.screen()).toEqual(lines(5, 'htop'));
  });
});

describe('清空终端内容的快捷键', () => {
  const press = (key: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
    key,
    metaKey: !!mods.meta,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
  });

  it('Mac：⌘K；Ctrl+K 留给终端（shell 里是删到行尾）', () => {
    expect(isClearTerminalKey(press('k', { meta: true }), true)).toBe(true);
    expect(isClearTerminalKey(press('K', { meta: true }), true)).toBe(true);
    expect(isClearTerminalKey(press('k', { ctrl: true }), true)).toBe(false);
    expect(isClearTerminalKey(press('k', { meta: true, shift: true }), true)).toBe(false);
    expect(isClearTerminalKey(press('k', { meta: true, alt: true }), true)).toBe(false);
  });

  it('Windows / Linux：Ctrl+Shift+K；Ctrl+K 留给终端', () => {
    expect(isClearTerminalKey(press('K', { ctrl: true, shift: true }), false)).toBe(true);
    expect(isClearTerminalKey(press('k', { ctrl: true }), false)).toBe(false);
    expect(isClearTerminalKey(press('k', { meta: true }), false)).toBe(false);
  });

  it('右键菜单上的按键文字', () => {
    expect(terminalMenuLabels(true)).toEqual({ copy: '⌘C', paste: '⌘V', find: '⌘F', clear: '⌘K' });
    expect(terminalMenuLabels(false)).toEqual({ copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V', find: 'Ctrl+Shift+F', clear: 'Ctrl+Shift+K' });
  });
});

// AI 标签页从缓冲区取命令输出（docs/specs/ai-channel.md），clear 前后取到的要对

const TOKEN = '0123456789abcdef';
const enc = new TextEncoder();
const tick = () => new Promise((r) => setTimeout(r, 0));

function manualClock(): AiClock & { advance(ms: number): void } {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      timers.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout(h) {
      timers.delete(h as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now) break;
        timers.delete(id);
        t.fn();
      }
    },
  };
}

/** 装好钩子的 AI 标签页（照 bash 回答探测、安装），终端照 openSession 那样保留 clear 前的内容 */
async function hookedShell() {
  const term = new Terminal({ cols: 80, rows: 24, scrollback: 5000, allowProposedApi: true });
  keepScrollbackOnClear(term);
  const clock = manualClock();
  const sent: string[] = [];
  const shell = new AiShell(term, { token: TOKEN, clock });
  const out = async (data: string) => {
    shell.output(enc.encode(data), () => {});
    await new Promise<void>((r) => term.write('', r));
  };
  const nextSent = async () => {
    for (let i = 0; i < 200 && sent.length === 0; i++) await tick();
    return sent.shift();
  };
  shell.attach((s) => sent.push(s));
  await out('Welcome\r\n$ ');
  clock.advance(AI_TIMING.settleQuiet);
  expect(await nextSent()).toBe(probeLine(TOKEN));
  await out(`${probeLine(TOKEN).trim()}\r\n\x1b]7797;${TOKEN};S;/bin/bash\x07$ `);
  expect(await nextSent()).toBe(installLine(TOKEN));
  await out(`echo…\r\n\x1b]7797;${TOKEN};P;0\x07$ `);
  expect(shell.phase).toBe('ready');
  return { term, shell, out, nextSent };
}

const prompt = `\x1b]7797;${TOKEN};P;0\x07$ `;

function done(r: RunOutcome) {
  expect(r.kind).toBe('done');
  return r as Extract<RunOutcome, { kind: 'done' }>;
}

describe('AI 标签页取输出', () => {
  it('AI 执行 clear：没有输出；之后读终端还能看到 clear 之前的内容', async () => {
    const t = await hookedShell();
    const run = t.shell.run('clear', 5000);
    await t.nextSent();
    await t.out(`clear\r\n${LINUX_CLEAR}${prompt}`);
    expect(done(await run)).toMatchObject({ exitCode: 0, output: [], scrolledOut: false });
    expect(await t.shell.read(10, 0)).toEqual(['Welcome', '$ clear', '$']);
  });

  it('一条命令里先输出、再 clear、再输出：两段都取到', async () => {
    const t = await hookedShell();
    const run = t.shell.run('echo before; clear; echo after', 5000);
    await t.nextSent();
    await t.out(`echo before; clear; echo after\r\nbefore\r\n${LINUX_CLEAR}after\r\n${prompt}`);
    expect(done(await run).output).toEqual(['before', 'after']);
  });

  it('AI 命令在跑时所有者清空终端内容：取当前缓冲区里还在的，并说明更早的已不在', async () => {
    const t = await hookedShell();
    const run = t.shell.run('sleep 1; echo done', 5000);
    await t.nextSent();
    await t.out('sleep 1; echo done\r\n');
    clearTerminal(t.term);
    await t.out(`done\r\n${prompt}`);
    expect(done(await run)).toMatchObject({ output: ['done'], scrolledOut: true });
  });
});
