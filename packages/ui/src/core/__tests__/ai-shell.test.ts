import { readFileSync } from 'node:fs';
import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import {
  AI_TIMING,
  AiError,
  AiShell,
  displayWidth,
  echoRows,
  hookInput,
  installLine,
  markerInput,
  parseMarker,
  probeLine,
  scanMarkers,
  shellProfile,
  tailLines,
  type AiClock,
  type RunOutcome,
} from '../ai-shell';

// 状态机用真实字节流验证：__fixtures__/ai-shell/ 下是在本机 pty 里录的 bash 3.2、zsh、dash、tcsh
//（录制脚本 record.py，重录方法写在它开头）。xterm 在 node 里不 open 也能解析、取缓冲区，用的是真 xterm。

const TOKEN = '0123456789abcdef';
const enc = new TextEncoder();

/** 手动拨的钟：状态机的计时器都走它，xterm 自己的计时照常 */
function manualClock(): AiClock & { advance(ms: number): void; pending(): number; time(): number } {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h) {
      timers.delete(h as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const t of timers) if (t[1].at <= target && (!next || t[1].at < next[1].at)) next = t;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    pending: () => timers.size,
    time: () => now,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: { cols?: number; rows?: number; scrollback?: number } = {}) {
  const term = new Terminal({ cols: opts.cols ?? 80, rows: opts.rows ?? 24, scrollback: opts.scrollback ?? 5000, allowProposedApi: true });
  const clock = manualClock();
  const sent: string[] = [];
  const shell = new AiShell(term, { token: TOKEN, clock, now: () => 1_000_000 + clock.time() });
  const flush = () => new Promise<void>((r) => term.write('', r));
  let acked = 0;
  const out = async (data: string | Uint8Array) => {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    shell.output(bytes, () => (acked += bytes.length));
    await flush();
  };
  /** 等状态机发出下一段字（它在 await xterm 的回调） */
  const nextSent = async (): Promise<string> => {
    for (let i = 0; i < 200 && sent.length === 0; i++) await tick();
    const s = sent.shift();
    if (s === undefined) throw new Error('状态机没有发出任何内容');
    return s;
  };
  const screen = () => tailLines(term.buffer.active, 1000);
  return { term, clock, sent, shell, out, flush, nextSent, screen, acked: () => acked };
}

interface Fixture {
  name: string;
  mode: string;
  cols: number;
  rows: number;
  token: string;
  events: ({ out: string } | { in: string; step: 'probe' | 'install' | 'run'; command?: string })[];
}

function load(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`../__fixtures__/ai-shell/${name}.json`, import.meta.url), 'utf8')) as Fixture;
}

/** 把录下来的字节按原样的分块喂给状态机；录的时候发出去的字，要求状态机这次发的一字不差 */
async function replay(name: string) {
  const fx = load(name);
  const t = setup({ cols: fx.cols, rows: fx.rows });
  t.shell.attach((s) => t.sent.push(s));
  const results = new Map<string, RunOutcome>();
  let pending: { command: string; promise: Promise<RunOutcome> } | null = null;
  let afterInstall: string[] | null = null;
  const settle = async () => {
    if (!pending) return;
    results.set(pending.command, await pending.promise);
    pending = null;
  };
  for (const ev of fx.events) {
    if ('out' in ev) {
      await t.out(Uint8Array.from(Buffer.from(ev.out, 'base64')));
      continue;
    }
    if (ev.step === 'probe') {
      t.clock.advance(AI_TIMING.settleQuiet);
      expect(await t.nextSent()).toBe(ev.in);
    } else if (ev.step === 'install') {
      expect(await t.nextSent()).toBe(ev.in);
    } else {
      await settle();
      afterInstall ??= t.screen();
      pending = { command: ev.command!, promise: t.shell.run(ev.command!, 60_000) };
      expect(await t.nextSent()).toBe(ev.in);
    }
  }
  await settle();
  return { ...t, fx, results, afterInstall: afterInstall ?? [] };
}

function done(r: RunOutcome | undefined) {
  expect(r?.kind).toBe('done');
  return r as Extract<RunOutcome, { kind: 'done' }>;
}

const SEQ = Array.from({ length: 300 }, (_, i) => String(i + 1));
const XS = 'x'.repeat(100);

describe('录下来的真实 shell', () => {
  it('bash 3.2（没有 PS0）：钩子装上，$? 和原有的 PROMPT_COMMAND 都不受影响，回显不显示', async () => {
    const r = await replay('bash-3.2');
    expect(r.shell.mode).toBe('hook');
    expect(r.shell.shell).toBe('/bin/bash');
    // 探测行、安装行的回显都没进终端，只剩新的提示符
    expect(r.afterInstall).toEqual(['[0] $']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    // 原有的 PROMPT_COMMAND 看到的 $? 是 1，下一条命令看到的 $? 也是 1
    expect(done(r.results.get('echo "$__seen $?"'))).toMatchObject({ exitCode: 0, output: ['1 1'] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    // 回显折成两行（readline 在行尾输出「空格 + 回车」），按列数算跳过
    expect(done(r.results.get(`echo ${XS}`)).output).toEqual([XS]);
    expect(done(r.results.get('seq 1 300')).output).toEqual(SEQ);
    // 没有 C 标记的多行命令：回显一并带上（从提示符后面开始）
    expect(done(r.results.get('for i in 1 2 3\ndo\n  echo "line $i"\ndone')).output).toEqual([
      'for i in 1 2 3',
      '> do',
      '>   echo "line $i"',
      '> done',
      'line 1',
      'line 2',
      'line 3',
    ]);
    // 提示符里的 $? 照常显示（false 之后是 [1]）
    expect(r.screen().join('\n')).toContain('[1] $ echo "$__seen $?"');
    expect(r.screen().join('\n')).not.toContain('7797');
    expect(r.acked()).toBeGreaterThan(0);
  });

  it('zsh：有 C 标记，输出起点准确；PROMPT_SP 补的 % 去掉', async () => {
    const r = await replay('zsh');
    expect(r.shell.mode).toBe('hook');
    expect(r.afterInstall).toEqual(['[0] %']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    expect(done(r.results.get('echo "$__seen $?"'))).toMatchObject({ exitCode: 0, output: ['1 1'] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    expect(done(r.results.get(`echo ${XS}`)).output).toEqual([XS]);
    expect(done(r.results.get('seq 1 300')).output).toEqual(SEQ);
    expect(done(r.results.get('for i in 1 2 3\ndo\n  echo "line $i"\ndone')).output).toEqual(['line 1', 'line 2', 'line 3']);
    expect(r.screen().join('\n')).toContain('[1] % echo "$__seen $?"');
    expect(r.screen().join('\n')).not.toContain('7797');
  });

  it('dash：装不了钩子（回 N），逐条标记，退出码用 $?', async () => {
    const r = await replay('dash');
    expect(r.shell.mode).toBe('marker');
    expect(r.afterInstall).toEqual(['$']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    // 逐条标记的代价：上一条命令后面那句 printf 自己也是命令，下一条看到的 $? 是它的 0
    expect(done(r.results.get('echo $?'))).toMatchObject({ exitCode: 0, output: ['0'] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    expect(done(r.results.get('seq 1 300')).output).toEqual(SEQ);
    const loop = done(r.results.get('for i in 1 2 3\ndo\n  echo "line $i"\ndone'));
    expect(loop.exitCode).toBe(0);
    expect(loop.output.slice(0, 4)).toEqual(['for i in 1 2 3', 'do', '  echo "line $i"', 'done']);
    expect(loop.output).toContain('line 3');
  });

  it('tcsh：不装钩子，逐条标记，退出码用 $status', async () => {
    const r = await replay('tcsh');
    expect(r.shell.mode).toBe('marker');
    expect(r.afterInstall).toEqual(['$']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    expect(done(r.results.get('echo $status'))).toMatchObject({ exitCode: 0, output: ['0'] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    expect(done(r.results.get('foreach i (1 2 3)\necho "line $i"\nend')).output).toContain('line 3');
  });

  it('命令记录：每条都记成 AI 的，退出码、输出和 run_command 拿到的一样', async () => {
    for (const name of ['bash-3.2', 'zsh', 'dash', 'tcsh']) {
      const r = await replay(name);
      const list = await r.shell.listCommands();
      expect(list.map((c) => c.command)).toEqual([...r.results.keys()]);
      for (const c of list) {
        const res = done(r.results.get(c.command));
        expect(c).toMatchObject({ by: 'ai', exitCode: res.exitCode, state: 'done' });
        expect((await r.shell.commandOutput(c.id))?.output, `${name}: ${c.command}`).toEqual(res.output);
      }
    }
  });

  it('样例里的探测行、安装行就是现在的写法（改了写法要重录）', () => {
    const bash = load('bash-3.2').events.filter((e) => 'in' in e);
    expect(bash[0]).toMatchObject({ step: 'probe', in: probeLine(TOKEN) });
    expect(bash[1]).toMatchObject({ step: 'install', in: installLine(TOKEN) });
  });
});

describe('标记', () => {
  it('口令不对、事件不认识的不认', () => {
    expect(parseMarker(`${TOKEN};P;0`, TOKEN)).toEqual({ event: 'P', param: '0' });
    expect(parseMarker(`${TOKEN};C`, TOKEN)).toEqual({ event: 'C', param: '' });
    expect(parseMarker(`${TOKEN};S;/bin/a;b`, TOKEN)).toEqual({ event: 'S', param: '/bin/a;b' });
    expect(parseMarker(`ffffffffffffffff;P;0`, TOKEN)).toBeNull();
    expect(parseMarker(`${TOKEN};X;0`, TOKEN)).toBeNull();
  });

  it('原始字节里找：BEL 或 ST 结尾，收到一半的等下一块', () => {
    const a = enc.encode(`echo\r\n\x1b]7797;${TOKEN};S;/bin/zsh\x07$ \x1b]7797;${TOKEN};P;3\x1b\\`);
    expect(scanMarkers(a, TOKEN).map((m) => [m.event, m.param])).toEqual([
      ['S', '/bin/zsh'],
      ['P', '3'],
    ]);
    const half = enc.encode(`x\x1b]7797;${TOKEN};P;1`);
    expect(scanMarkers(half, TOKEN)).toEqual([]);
    expect(scanMarkers(enc.encode(`x\x1b]7797;${TOKEN};P;1\x1b`), TOKEN)).toEqual([]);
    // 回显里的是字面上的 \033，不是真的 ESC，不算
    expect(scanMarkers(enc.encode(probeLine(TOKEN)), TOKEN)).toEqual([]);
    expect(scanMarkers(enc.encode(`\x1b]7797;bad;P;1\x07`), TOKEN)).toEqual([]);
  });

  it('逐条标记的写法：结尾分号、后台命令、带 # 的、多行的', () => {
    const tail = `printf '\\033]7797;${TOKEN};D;%s\\007' "$?"`;
    expect(markerInput('ls -l', TOKEN, '?')).toBe(`ls -l; ${tail}\r`);
    expect(markerInput('ls;  ', TOKEN, '?')).toBe(`ls; ${tail}\r`);
    expect(markerInput('sleep 9 &', TOKEN, '?')).toBe(`sleep 9 & ${tail}\r`);
    expect(markerInput('a && b', TOKEN, '?')).toBe(`a && b; ${tail}\r`);
    expect(markerInput('echo 1 # note', TOKEN, '?')).toBe(`echo 1 # note\r${tail}\r`);
    expect(markerInput('a\nb\n', TOKEN, '?')).toBe(`a\rb\r${tail}\r`);
    expect(markerInput('ls', TOKEN, 'status')).toBe(`ls; printf '\\033]7797;${TOKEN};D;%s\\007' $status\r`);
    expect(hookInput('a\r\nb\n\n')).toBe('a\rb\r');
  });

  it('按 $SHELL 决定装不装钩子', () => {
    expect(shellProfile('/usr/bin/fish')).toEqual({ install: false, statusVar: 'status' });
    expect(shellProfile('/bin/tcsh')).toEqual({ install: false, statusVar: 'status' });
    expect(shellProfile('/bin/bash')).toEqual({ install: true, statusVar: '?' });
    expect(shellProfile('')).toEqual({ install: true, statusVar: '?' });
  });

  it('显示宽度：汉字算两列', () => {
    expect(displayWidth('ls 目录')).toBe(7);
    expect(echoRows(2, 'a'.repeat(78), 80)).toBe(1);
    expect(echoRows(2, 'a'.repeat(79), 80)).toBe(2);
  });
});

/** 一个手写的“shell”：探测、安装照 bash 回答 */
async function hookedShell() {
  const t = setup();
  t.shell.attach((s) => t.sent.push(s));
  await t.out('Welcome\r\n$ ');
  t.clock.advance(AI_TIMING.settleQuiet);
  expect(await t.nextSent()).toBe(probeLine(TOKEN));
  await t.out(`${probeLine(TOKEN).trim()}\r\n\x1b]7797;${TOKEN};S;/bin/bash\x07$ `);
  expect(await t.nextSent()).toBe(installLine(TOKEN));
  await t.out(`echo…\r\n\x1b]7797;${TOKEN};P;0\x07$ `);
  expect(t.shell.phase).toBe('ready');
  return t;
}

describe('状态机', () => {
  it('“不显示”窗口里的输出照常回执，攒着不写进终端；标记分在两块里也认得', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    const before = t.acked();
    await t.out(`printf…\r\n\x1b]7797;${TOKEN};`);
    expect(t.acked()).toBeGreaterThan(before);
    expect(t.screen()).toEqual(['$']);
    await t.out(`S;/bin/bash\x07$ `);
    expect(await t.nextSent()).toBe(installLine(TOKEN));
  });

  it('探测行 3 秒没回应：攒着的原样补写（不吞掉真实输出），按安静判断', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('Password expired. Change now.\r\nCurrent password: ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out('\r\nNew password: ');
    expect(t.screen()).toEqual(['Password expired. Change now.', 'Current password:']);
    t.clock.advance(AI_TIMING.markerWait);
    await t.flush();
    expect(t.shell.mode).toBe('quiet');
    expect(t.screen()).toEqual(['Password expired. Change now.', 'Current password:', 'New password:']);
  });

  it('探测有回应、安装行没回应：补写回显，改用逐条标记；之后迟到的 P 改回钩子模式', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/ksh\x07$ `);
    await t.nextSent();
    t.clock.advance(AI_TIMING.markerWait);
    await t.flush();
    expect(t.shell.mode).toBe('marker');
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(t.shell.mode).toBe('hook');
  });

  it('按安静判断：输出停 1.5 秒算结束，退出码未知，最后的新提示符不算输出', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('menu> ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    t.clock.advance(AI_TIMING.markerWait);
    await t.flush();
    // 补写出来的探测行回显，这里手动清掉，模拟一个干净的提示符
    await t.out('\r\n$ ');
    const run = t.shell.run('uptime', 60_000);
    expect(await t.nextSent()).toBe('uptime\r');
    await t.out('uptime\r\n 10:00 up 3 days\r\n$ ');
    t.clock.advance(AI_TIMING.quietDone);
    expect(await run).toEqual({ kind: 'done', exitCode: null, output: [' 10:00 up 3 days'], scrolledOut: false });
  });

  it('窗口没结束时所有者敲的字先攒着，结束后再发', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    t.shell.ownerInput('l');
    await t.out('$ ');
    t.shell.ownerInput('s');
    t.clock.advance(AI_TIMING.settleQuiet);
    expect(await t.nextSent()).toBe(probeLine(TOKEN));
    await t.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    expect(await t.nextSent()).toBe(installLine(TOKEN));
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(await t.nextSent()).toBe('ls');
  });

  it('忙不忙：所有者敲了字没回车、回车后到下一个提示符之前、AI 命令在跑', async () => {
    const t = await hookedShell();
    expect(t.shell.busyReason()).toBeNull();
    t.shell.ownerInput('vim');
    expect(t.shell.busyReason()).toBe('终端中有尚未发送的输入');
    const busy = await t.shell.run('ls', 1000);
    expect(busy).toMatchObject({ kind: 'busy', reason: '终端中有尚未发送的输入', recent: ['Welcome', '$'] });
    t.shell.ownerInput('\r');
    expect(t.shell.busyReason()).toBe('终端中有命令正在执行');
    // vim 里敲的字是给 vim 的，不算
    t.shell.ownerInput(':q');
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(t.shell.busyReason()).toBeNull();
    // Ctrl-C 丢掉这一行
    t.shell.ownerInput('rm -rf');
    t.shell.ownerInput('\x03');
    expect(t.shell.busyReason()).toBeNull();
    // 焦点上报不是输入
    t.shell.ownerInput('\x1b[I');
    expect(t.shell.busyReason()).toBeNull();
    // 所有者的按键照常发给服务器
    expect(t.sent.splice(0)).toEqual(['vim', '\r', ':q', 'rm -rf', '\x03', '\x1b[I']);

    const run = t.shell.run('sleep 100', 5000);
    expect(await t.nextSent()).toBe('sleep 100\r');
    expect(t.shell.busyReason()).toBe('上一条命令仍在运行');
    await t.out('sleep 100\r\n');
    t.clock.advance(5000);
    expect(await run).toEqual({ kind: 'running', output: [], scrolledOut: false });
    // 到了时限仍算在跑，P 到了才清
    expect(t.shell.commandRunning).toBe(true);
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(t.shell.commandRunning).toBe(false);
    expect(t.shell.busyReason()).toBeNull();
  });

  it('输出没换行结尾时按列截断，提示符不算进去', async () => {
    const t = await hookedShell();
    const run = t.shell.run('printf abc', 5000);
    await t.nextSent();
    await t.out(`printf abc\r\nabc\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(await run).toMatchObject({ kind: 'done', exitCode: 0, output: ['abc'] });
  });

  it('起点滚出缓冲区：从最上面取，并说明', async () => {
    const t = setup({ scrollback: 20, rows: 5 });
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    const run = t.shell.run('seq 1 100', 5000);
    await t.nextSent();
    await t.out(`seq 1 100\r\n${SEQ.slice(0, 100).join('\r\n')}\r\n\x1b]7797;${TOKEN};P;0\x07$ `);
    const r = done(await run);
    expect(r.scrolledOut).toBe(true);
    expect(r.output.at(-1)).toBe('100');
    expect(r.output.length).toBeLessThan(30);
  });

  it('连接断开、停止使用：等着的请求马上得到原因', async () => {
    const t = await hookedShell();
    const run = t.shell.run('sleep 100', 60_000);
    await t.nextSent();
    t.shell.detach('连接已断开：网络中断');
    await expect(run).rejects.toThrow(new AiError('连接已断开：网络中断'));
    await expect(t.shell.whenReady()).rejects.toThrow('连接已断开：网络中断');

    const u = await hookedShell();
    const wait = u.shell.whenReady();
    await wait;
    const r2 = u.shell.run('top', 60_000);
    await u.nextSent();
    u.shell.dispose('用户已停止 AI 使用该会话');
    await expect(r2).rejects.toThrow('用户已停止 AI 使用该会话');
    await expect(u.shell.read(10, 0)).rejects.toThrow('用户已停止 AI 使用该会话');
  });

  it('read 等待时 AI 命令结束就不再等', async () => {
    const t = await hookedShell();
    void t.shell.run('make', 1000);
    await t.nextSent();
    t.clock.advance(1000);
    await tick();
    const read = t.shell.read(5, 30_000);
    await t.out(`make\r\nbuilt\r\n\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(await read).toEqual(['Welcome', '$ make', 'built', '$']);
  });
});

describe('命令记录（list_commands、read_command_output）', () => {
  const P = (code: number) => `\x1b]7797;${TOKEN};P;${code}\x07`;
  const C = `\x1b]7797;${TOKEN};C\x07`;

  it('有 C 标记：所有者逐字敲的、命令栏整行发的，分得出命令、退出码、输出', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('l');
    t.shell.ownerInput('s');
    await t.out('ls');
    t.clock.advance(2000);
    t.shell.ownerInput('\r');
    await t.out(`\r\n${C}a.txt  b.txt\r\n`);
    t.clock.advance(500);
    await t.out(`${P(0)}$ `);
    t.shell.ownerInput('false\r');
    await t.out(`false\r\n${C}${P(1)}$ `);
    const list = await t.shell.listCommands();
    expect(list).toEqual([
      { id: 1, by: 'owner', command: 'ls', startedAt: 1_002_400, endedAt: 1_002_900, exitCode: 0, state: 'done' },
      { id: 2, by: 'owner', command: 'false', startedAt: 1_002_900, endedAt: 1_002_900, exitCode: 1, state: 'done' },
    ]);
    expect(await t.shell.commandOutput(1)).toMatchObject({ output: ['a.txt  b.txt'], scrolledOut: false, gone: false });
    expect(await t.shell.commandOutput(2)).toMatchObject({ output: [], gone: false });
    expect(await t.shell.commandOutput(9)).toBeNull();
  });

  it('AI 的命令也记，记成 AI；发命令前所有者执行过、还没告诉 AI 的命令随结果一起给出，只给一次', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('uptime\r');
    await t.out(`uptime\r\n${C} 10:00 up 3 days\r\n${P(0)}$ `);
    t.sent.splice(0);
    const run = t.shell.run('echo hi', 5000);
    expect(await t.nextSent()).toBe('echo hi\r');
    await t.out(`echo hi\r\n${C}hi\r\n${P(0)}$ `);
    const r = done(await run);
    expect(r.output).toEqual(['hi']);
    expect(r.earlier).toEqual([expect.objectContaining({ id: 1, by: 'owner', command: 'uptime', exitCode: 0 })]);
    t.sent.splice(0);
    const again = t.shell.run('echo 2', 5000);
    await t.nextSent();
    await t.out(`echo 2\r\n${C}2\r\n${P(0)}$ `);
    expect(done(await again).earlier).toBeUndefined();
    expect((await t.shell.listCommands()).map((c) => [c.id, c.by, c.command])).toEqual([
      [1, 'owner', 'uptime'],
      [2, 'ai', 'echo hi'],
      [3, 'ai', 'echo 2'],
    ]);
    expect(await t.shell.commandOutput(2)).toMatchObject({ output: ['hi'] });
  });

  it('AI 用 send_input 在提示符后面按的回车，这条命令算 AI 的', async () => {
    const t = await hookedShell();
    await t.shell.input('whoami');
    await t.out('whoami');
    await t.shell.input('\r');
    await t.out(`\r\n${C}root\r\n${P(0)}$ `);
    expect(await t.shell.listCommands()).toEqual([expect.objectContaining({ by: 'ai', command: 'whoami', exitCode: 0 })]);
  });

  it('空回车、Ctrl-C 丢掉的一行不算命令，编号不跳', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('\r');
    await t.out(`\r\n${P(0)}$ `);
    t.shell.ownerInput('rm -rf /tmp/x');
    await t.out('rm -rf /tmp/x');
    t.shell.ownerInput('\x03');
    await t.out(`^C\r\n${P(130)}$ `);
    t.shell.ownerInput('id\r');
    await t.out(`id\r\n${C}uid=0\r\n${P(0)}$ `);
    expect((await t.shell.listCommands()).map((c) => [c.id, c.command])).toEqual([[1, 'id']]);
  });

  it('一次粘贴两行：第二条没有回车记录，从提示符后面取文字，仍算所有者的', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('pwd\rid\r');
    await t.out(`pwd\r\n${C}/root\r\n${P(0)}$ id\r\n${C}uid=0\r\n${P(0)}$ `);
    const list = await t.shell.listCommands();
    expect(list.map((c) => [c.by, c.command, c.exitCode])).toEqual([
      ['owner', 'pwd', 0],
      ['owner', 'id', 0],
    ]);
    expect(await t.shell.commandOutput(2)).toMatchObject({ output: ['uid=0'] });
  });

  it('没有 C 标记的 bash：回车到下一个提示符算一条，第一行是命令，其余是输出；空回车不算', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('ls\r');
    await t.out(`ls\r\na.txt\r\nb.txt\r\n${P(0)}$ `);
    t.shell.ownerInput('\r');
    await t.out(`\r\n${P(0)}$ `);
    t.sent.splice(0);
    const run = t.shell.run('echo hi', 5000);
    await t.nextSent();
    await t.out(`echo hi\r\nhi\r\n${P(0)}$ `);
    expect(done(await run).output).toEqual(['hi']);
    expect((await t.shell.listCommands()).map((c) => [c.id, c.by, c.command])).toEqual([
      [1, 'owner', 'ls'],
      [2, 'ai', 'echo hi'],
    ]);
    expect(await t.shell.commandOutput(1)).toMatchObject({ output: ['a.txt', 'b.txt'] });
    expect(await t.shell.commandOutput(2)).toMatchObject({ output: ['hi'] });
  });

  it('还在运行的取到目前为止；连接断开记成「连接断开」', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('tail -f log\r');
    await t.out(`tail -f log\r\n${C}line 1\r\n`);
    expect(await t.shell.commandOutput(1)).toMatchObject({ info: { state: 'running', endedAt: null }, output: ['line 1'] });
    t.shell.detach('连接已断开');
    expect(await t.shell.listCommands()).toEqual([expect.objectContaining({ command: 'tail -f log', state: 'lost', exitCode: null })]);
  });

  it('逐条标记：只记 AI 的命令', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/sh\x07`);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};N\x07$ `);
    expect(t.shell.mode).toBe('marker');
    t.shell.ownerInput('ls\r');
    await t.out('ls\r\na.txt\r\n$ ');
    t.sent.splice(0);
    const run = t.shell.run('false', 5000);
    await t.nextSent();
    await t.out(`false; printf …\r\n\x1b]7797;${TOKEN};D;1\x07$ `);
    expect(done(await run).exitCode).toBe(1);
    expect(await t.shell.listCommands()).toEqual([expect.objectContaining({ id: 1, by: 'ai', command: 'false', exitCode: 1, state: 'done' })]);
  });

  it('终端被清空：输出注明已不在缓冲区，命令文字还在', async () => {
    const t = await hookedShell();
    t.shell.ownerInput('ls\r');
    await t.out(`ls\r\n${C}a.txt\r\n${P(0)}$ `);
    t.term.clear();
    await t.flush();
    const out = await t.shell.commandOutput(1);
    expect(out?.gone || out?.scrolledOut).toBe(true);
    expect((await t.shell.listCommands())[0]?.command).toBe('ls');
  });
});

describe('read_terminal 只取新内容', () => {
  const P = `\x1b]7797;${TOKEN};P;0\x07`;
  const C = `\x1b]7797;${TOKEN};C\x07`;

  it('从 AI 上次读取或执行命令之后算起，含所有者敲的命令；读完就挪到现在', async () => {
    const t = await hookedShell();
    expect(await t.shell.readText({ since: true, waitMs: 0, markSeen: true })).toEqual({ lines: [], scrolledOut: false });
    t.shell.ownerInput('ls\r');
    await t.out(`ls\r\n${C}a.txt\r\n${P}$ `);
    expect(await t.shell.readText({ since: true, waitMs: 0, markSeen: true })).toEqual({ lines: ['ls', 'a.txt', '$'], scrolledOut: false });
    expect((await t.shell.readText({ since: true, waitMs: 0, markSeen: true })).lines).toEqual([]);
    t.sent.splice(0);
    const run = t.shell.run('echo hi', 5000);
    await t.nextSent();
    await t.out(`echo hi\r\n${C}hi\r\n${P}$ `);
    await run;
    await t.out('background job done\r\n');
    expect((await t.shell.readText({ since: true, waitMs: 0, markSeen: false })).lines).toEqual(['background job done']);
    // markSeen 为 false（按关键字查找）不挪
    expect((await t.shell.readText({ since: true, waitMs: 0, markSeen: true })).lines).toEqual(['background job done']);
  });

  it('上次的位置已滚出缓冲区：从最上面取，并说明', async () => {
    const t = setup({ scrollback: 20, rows: 5 });
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    await t.nextSent();
    await t.out(`${P}$ `);
    await t.out(`${SEQ.slice(0, 100).join('\r\n')}\r\n`);
    const r = await t.shell.readText({ since: true, waitMs: 0, markSeen: true });
    expect(r.scrolledOut).toBe(true);
    expect(r.lines.at(-1)).toBe('100');
  });
});
