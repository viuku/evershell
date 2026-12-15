import { readFileSync } from 'node:fs';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import {
  AI_TIMING,
  AiCancelled,
  AiError,
  AiMoved,
  AiShell,
  HELD_MAX,
  MarkerScanner,
  displayWidth,
  echoRows,
  hookGroupInput,
  hookInput,
  installLine,
  looksLikePrompt,
  markerInput,
  parseMarker,
  probeLine,
  samePrompt,
  scanMarkers,
  shellProfile,
  tailLines,
  type AiClock,
  type AiShellState,
  type RunOutcome,
} from '../ai-shell';

// 状态机用真实字节流验证：__fixtures__/ai-shell/ 下是在本机 pty 里录的 bash 3.2、zsh、dash、ksh、tcsh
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
  /** key：命令跑起来以后 AI 发的按键（send_input），比如 Ctrl+C */
  events: ({ out: string } | { in: string; step: 'probe' | 'install' | 'run' | 'key'; command?: string })[];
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
  let pending: { command: string; promise: Promise<RunOutcome>; keyed: boolean } | null = null;
  let afterInstall: string[] | null = null;
  const settle = async () => {
    if (!pending) return;
    // 按过 Ctrl+C 的：结束标记可能不来，输出安静下来、回到提示符才算结束
    if (pending.keyed) t.clock.advance(AI_TIMING.quietDone);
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
    } else if (ev.step === 'key') {
      await t.shell.input(ev.in);
      expect(await t.nextSent()).toBe(ev.in);
      if (pending) pending.keyed = true;
    } else {
      await settle();
      afterInstall ??= t.screen();
      pending = { command: ev.command!, promise: t.shell.run(ev.command!, 60_000), keyed: false };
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
    // 没有 C 标记的多行命令：回显一并带上（从提示符后面开始）。多行命令包成一组 { … } 敲进去
    expect(done(r.results.get('for i in 1 2 3\ndo\n  echo "line $i"\ndone')).output).toEqual([
      '{ for i in 1 2 3',
      '> do',
      '>   echo "line $i"',
      '> done',
      '> }',
      'line 1',
      'line 2',
      'line 3',
    ]);
    // 两行各是一条命令：包成一组以后第一行跑完不再来 P，等到第二行跑完才算结束
    expect(done(r.results.get('sleep 1\necho two'))).toMatchObject({ exitCode: 0, output: ['{ sleep 1', '> echo two', '> }', 'two'] });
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
    // 两行各是一条命令：一组只有一个 C、一个 P，输出是两行的
    expect(done(r.results.get('sleep 1\necho two'))).toMatchObject({ exitCode: 0, output: ['two'] });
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
    // 运行中按 Ctrl+C：dash 连后面那句 printf 一起丢掉，结束标记不来。回到提示符算结束（退出码未知），下一条照常执行
    expect(done(r.results.get('sleep 30'))).toMatchObject({ exitCode: null, output: ['^C'] });
    expect(done(r.results.get('echo after'))).toMatchObject({ exitCode: 0, output: ['after'] });
  });

  it('ksh：装不了钩子（回 N），逐条标记；Ctrl+C 后新提示符接在 ^C 后面也认得', async () => {
    const r = await replay('ksh');
    expect(r.shell.mode).toBe('marker');
    expect(r.shell.shell).toBe('/bin/ksh');
    expect(r.afterInstall).toEqual(['$']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    expect(done(r.results.get('for i in 1 2 3\ndo\n  echo "line $i"\ndone')).output).toContain('line 3');
    // 「^C$ 」在同一行：那一行是新提示符，不算输出
    expect(done(r.results.get('sleep 30'))).toMatchObject({ exitCode: null, output: [] });
    expect(done(r.results.get('echo after'))).toMatchObject({ exitCode: 0, output: ['after'] });
  });

  it('tcsh：不装钩子，逐条标记，退出码用 $status', async () => {
    const r = await replay('tcsh');
    expect(r.shell.mode).toBe('marker');
    expect(r.afterInstall).toEqual(['$']);
    expect(done(r.results.get('false'))).toMatchObject({ exitCode: 1, output: [] });
    expect(done(r.results.get('echo $status'))).toMatchObject({ exitCode: 0, output: ['0'] });
    expect(done(r.results.get('printf abc'))).toMatchObject({ exitCode: 0, output: ['abc'] });
    expect(done(r.results.get('foreach i (1 2 3)\necho "line $i"\nend')).output).toContain('line 3');
    expect(done(r.results.get('sleep 30'))).toMatchObject({ exitCode: null, output: ['^C'] });
    expect(done(r.results.get('echo after'))).toMatchObject({ exitCode: 0, output: ['after'] });
  });

  it('命令记录：每条都记成 AI 的，退出码、输出和 run_command 拿到的一样', async () => {
    for (const name of ['bash-3.2', 'zsh', 'dash', 'ksh', 'tcsh']) {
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

// ---------- 搬家：会话移到另一个窗口（docs/specs/tab-windows.md「主窗口的会话总表」） ----------
//
// 搬家照 session-manager 的步骤做：等装钩子那一小会儿过去（settled）、等 xterm 写完、导出状态，
// 用 @xterm/addon-serialize 把终端内容写进同样大小的新终端，restore，接上连接后 resume。
// 状态经 JSON 往返一次（包是 JSON 字符串）。

const PM = (code: number) => `\x1b]7797;${TOKEN};P;${code}\x07`;
const CM = `\x1b]7797;${TOKEN};C\x07`;
const DM = (code: number) => `\x1b]7797;${TOKEN};D;${code}\x07`;

interface Size {
  cols: number;
  rows: number;
  scrollback: number;
}

function serialize(term: Terminal): string {
  const addon = new SerializeAddon();
  term.loadAddon(addon);
  const data = addon.serialize();
  addon.dispose();
  return data;
}

/** 和 setup 一样的一套，但能搬家：term、shell 换成新窗口里的 */
function harness(opts: Partial<Size> = {}) {
  const size: Size = { cols: opts.cols ?? 80, rows: opts.rows ?? 24, scrollback: opts.scrollback ?? 5000 };
  const clock = manualClock();
  const now = () => 1_000_000 + clock.time();
  const sent: string[] = [];
  const send = (s: string) => void sent.push(s);
  let term = new Terminal({ ...size, allowProposedApi: true });
  let shell = new AiShell(term, { token: TOKEN, clock, now });
  const flush = () => new Promise<void>((r) => term.write('', r));
  /** 交给状态机，不等 xterm 写完（录下来的样例块数多，每块都等太慢） */
  const feed = (data: string | Uint8Array) => shell.output(typeof data === 'string' ? enc.encode(data) : data, () => {});
  const out = async (data: string | Uint8Array) => {
    feed(data);
    await flush();
  };
  return {
    clock,
    sent,
    send,
    get term() {
      return term;
    },
    get shell() {
      return shell;
    },
    flush,
    feed,
    out,
    async nextSent(): Promise<string> {
      for (let i = 0; i < 200 && sent.length === 0; i++) await tick();
      const s = sent.shift();
      if (s === undefined) throw new Error('状态机没有发出任何内容');
      return s;
    },
    screen: () => tailLines(term.buffer.active, 1000),
    /**
     * 搬到另一个窗口。before：resume 之前就到了的输出（Rust 里排着的输出可能比 adopt 的回复先到）；
     * into：新终端的回滚区大小不同时
     */
    async move(o: { before?: string; into?: Partial<Size> } = {}): Promise<AiShellState> {
      await shell.settled();
      await flush();
      const state = shell.exportState();
      if (!state) throw new Error('没有导出状态');
      const data = serialize(term);
      const next = new Terminal({ ...size, ...o.into, allowProposedApi: true });
      await new Promise<void>((r) => next.write(data, r));
      const copy = JSON.parse(JSON.stringify(state)) as AiShellState;
      term = next;
      shell = AiShell.restore(next, copy, { clock, now });
      if (o.before !== undefined) await out(o.before);
      // 连着的才接上；断开的等所有者重连时照常 attach
      if (copy.phase === 'ready') shell.resume(send);
      // 让等着的调用到新位置重来
      for (let i = 0; i < 2; i++) await tick();
      return copy;
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** 准备好一个 AI 标签页：钩子（zsh，有 C 标记）、逐条标记（sh 回 N）、按安静判断（探测没回应） */
async function ready(mode: 'hook' | 'marker' | 'quiet', size: Partial<Size> = {}): Promise<Harness> {
  const h = harness(size);
  h.shell.attach(h.send);
  await h.out('Welcome\r\n$ ');
  h.clock.advance(AI_TIMING.settleQuiet);
  expect(await h.nextSent()).toBe(probeLine(TOKEN));
  if (mode === 'quiet') {
    h.clock.advance(AI_TIMING.markerWait);
    await h.flush();
  } else {
    await h.out(`\x1b]7797;${TOKEN};S;${mode === 'hook' ? '/bin/zsh' : '/bin/sh'}\x07`);
    expect(await h.nextSent()).toBe(installLine(TOKEN));
    await h.out(`\x1b]7797;${TOKEN};${mode === 'hook' ? 'P;0' : 'N'}\x07$ `);
  }
  expect(h.shell.mode).toBe(mode);
  return h;
}

/** 照会话总表的做法执行一条命令：runStart，再 runWait；以 AiMoved 结束的等搬完，到新位置按同一个编号、按剩余时间接着等 */
async function runAcross(h: Harness, command: string, timeoutMs: number): Promise<RunOutcome> {
  const start = await h.shell.runStart(command);
  if (start.kind === 'busy') return start;
  const deadline = h.clock.time() + timeoutMs;
  for (;;) {
    const shell = h.shell;
    try {
      const r = await shell.runWait(start.run, deadline - h.clock.time());
      return start.earlier ? { ...r, earlier: start.earlier } : r;
    } catch (err) {
      if (!(err instanceof AiMoved)) throw err;
      for (let i = 0; i < 1000 && h.shell === shell; i++) await tick();
      if (h.shell === shell) throw new Error('搬家没有完成');
    }
  }
}

/** 搬家时会以 AiMoved 结束的调用：先接住，免得在断言之前被当成没人处理的拒绝 */
function caught(p: Promise<unknown>): Promise<unknown> {
  return p.catch((e: unknown) => e);
}

/** 命令记录和每条的输出 */
async function logOf(shell: AiShell) {
  const list = await shell.listCommands();
  const out = [];
  for (const c of list) out.push(await shell.commandOutput(c.id));
  return out;
}

/**
 * 和 replay 一样喂录下来的字节，但命令走 runStart + runWait（how 为 'run' 时照旧用 run，当对照组）。
 * moves(命令, 第几块) 返回几，就在那一块输出之后搬几次家（-1：刚发出命令、还没有输出时）
 */
async function replayMoving(name: string, moves: (command: string, chunk: number) => number, how: 'steps' | 'run' = 'steps') {
  const fx = load(name);
  const h = harness({ cols: fx.cols, rows: fx.rows });
  h.shell.attach(h.send);
  const results = new Map<string, RunOutcome>();
  let pending: { command: string; promise: Promise<RunOutcome>; keyed: boolean } | null = null;
  let current: string | null = null;
  let chunk = 0;
  let moved = 0;
  const move = async (n: number) => {
    for (let i = 0; i < n; i++, moved++) await h.move();
  };
  const settle = async () => {
    if (!pending) return;
    await h.flush();
    if (pending.keyed) h.clock.advance(AI_TIMING.quietDone);
    results.set(pending.command, await pending.promise);
    pending = null;
  };
  for (const ev of fx.events) {
    if ('out' in ev) {
      // 一块一块交给状态机（顺序和分块都照录的），只在搬家前等 xterm 写完（move 自己会等）
      h.feed(Uint8Array.from(Buffer.from(ev.out, 'base64')));
      if (current !== null) await move(moves(current, chunk++));
      continue;
    }
    if (ev.step === 'probe') {
      h.clock.advance(AI_TIMING.settleQuiet);
      expect(await h.nextSent()).toBe(ev.in);
    } else if (ev.step === 'install') {
      expect(await h.nextSent()).toBe(ev.in);
    } else if (ev.step === 'key') {
      await h.flush();
      await h.shell.input(ev.in);
      expect(await h.nextSent()).toBe(ev.in);
      if (pending) pending.keyed = true;
    } else {
      await settle();
      const command = ev.command!;
      pending = { command, promise: how === 'run' ? h.shell.run(command, 60_000) : runAcross(h, command, 60_000), keyed: false };
      // 搬过家以后下一条命令也是直接发，不重新探测、装钩子
      expect(await h.nextSent()).toBe(ev.in);
      current = ev.command!;
      chunk = 0;
      await move(moves(current, -1));
    }
  }
  await settle();
  return { h, results, moved };
}

const FIXTURES = ['bash-3.2', 'zsh', 'dash', 'ksh', 'tcsh'];

/** 录下来的样例每个只跑一次、几个测试共用：不搬家、一口气用 run 跑完的对照组，和不搬家、两步分开调的 */
const baselines = new Map<string, ReturnType<typeof replayMoving>>();
function baseline(name: string): ReturnType<typeof replayMoving> {
  let p = baselines.get(name);
  if (!p) baselines.set(name, (p = replayMoving(name, () => 0, 'run')));
  return p;
}
const twoStepRuns = new Map<string, ReturnType<typeof replayMoving>>();
function twoSteps(name: string): ReturnType<typeof replayMoving> {
  let p = twoStepRuns.get(name);
  if (!p) twoStepRuns.set(name, (p = replayMoving(name, () => 0)));
  return p;
}

/** 录下来的样例块数多，要多跑一会儿 */
const SLOW = 30_000;

describe('执行分两步：runStart、runWait', () => {
  for (const name of FIXTURES) {
    it(
      `run_equals_runStart_plus_runWait（${name}）：两步分开调和 run 的结果逐字相同`,
      async () => {
        const base = await baseline(name);
        const two = await twoSteps(name);
        expect(two.results).toEqual(base.results);
        expect(two.h.screen()).toEqual(base.h.screen());
      },
      SLOW,
    );
  }

  it('run_equals_runStart_plus_runWait：所有者先执行过的命令由 runStart 给出，忙的时候照旧返回 busy', async () => {
    const h = await ready('hook');
    h.shell.ownerInput('uptime\r');
    await h.out(`uptime\r\n${CM} 10:00 up 3 days\r\n${PM(0)}$ `);
    h.sent.splice(0);
    const s = await h.shell.runStart('echo hi');
    expect(s).toEqual({ kind: 'started', run: 1, earlier: [expect.objectContaining({ id: 1, by: 'owner', command: 'uptime', exitCode: 0 })] });
    expect(h.sent.splice(0)).toEqual(['echo hi\r']);
    expect(await h.shell.runStart('ls')).toEqual({ kind: 'busy', reason: '上一条命令仍在运行', recent: ['Welcome', '$ uptime', ' 10:00 up 3 days', '$'] });
    await h.out(`echo hi\r\n${CM}hi\r\n${PM(0)}$ `);
    expect(await h.shell.runWait(1, 5000)).toEqual({ kind: 'done', exitCode: 0, output: ['hi'], scrolledOut: false });
    // 编号接着往下排，告诉过的不再给
    expect(await h.shell.runStart('echo 2')).toEqual({ kind: 'started', run: 2 });
  });

  it('runWait_can_be_called_again_after_timeout：到时限返回到目前为止的输出，再调一次等到结束', async () => {
    const h = await ready('hook');
    expect(await h.shell.runStart('make')).toEqual({ kind: 'started', run: 1 });
    await h.out(`make\r\n${CM}step 1\r\n`);
    const first = h.shell.runWait(1, 1000);
    h.clock.advance(1000);
    expect(await first).toEqual({ kind: 'running', output: ['step 1'], scrolledOut: false });
    // 时限为 0：不等，直接取到目前为止的
    expect(await h.shell.runWait(1, 0)).toEqual({ kind: 'running', output: ['step 1'], scrolledOut: false });
    const second = h.shell.runWait(1, 5000);
    await h.out(`step 2\r\n${PM(2)}$ `);
    expect(await second).toEqual({ kind: 'done', exitCode: 2, output: ['step 1', 'step 2'], scrolledOut: false });
  });

  it('runWait_returns_lastDone_when_already_finished：没人等的时候结束的，后来的 runWait 直接取到', async () => {
    const h = await ready('marker');
    const s = await h.shell.runStart('false');
    expect(s).toEqual({ kind: 'started', run: 1 });
    await h.out(`false; printf …\r\n${DM(1)}$ `);
    expect(h.shell.commandRunning).toBe(false);
    const done = { kind: 'done', exitCode: 1, output: [], scrolledOut: false };
    expect(await h.shell.runWait(1, 1000)).toEqual(done);
    expect(await h.shell.runWait(1, 1000)).toEqual(done);
    // 只留最近一次
    await h.shell.runStart('true');
    await h.out(`true; printf …\r\n${DM(0)}$ `);
    expect(await h.shell.runWait(2, 1000)).toMatchObject({ kind: 'done', exitCode: 0 });
    await expect(h.shell.runWait(1, 1000)).rejects.toThrow(AiError);
  });

  it('runWait_with_unknown_run_throws：编号对不上抛 AiError（不是 AiMoved）；断开后按断开的原因答复', async () => {
    const h = await ready('hook');
    const err = await h.shell.runWait(7, 1000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err).not.toBeInstanceOf(AiMoved);
    expect((err as Error).message).toBe('无法获取该命令的执行结果');
    await h.shell.runStart('sleep 100');
    h.shell.detach('连接已断开：网络中断');
    await expect(h.shell.runWait(1, 1000)).rejects.toThrow('连接已断开：网络中断');
  });
});

describe('状态导出和恢复（会话移到另一个窗口）', () => {
  for (const name of FIXTURES) {
    it(
      `state_round_trip_keeps_command_outputs（${name}）：跑完几条命令后搬家，命令记录、每条的输出、屏幕文字与搬之前相同`,
      async () => {
        const r = await twoSteps(name);
        const before = await logOf(r.h.shell);
        const screen = r.h.screen();
        expect(before.map((o) => o?.info.command)).toEqual([...r.results.keys()]);
        expect(before).toEqual(await logOf((await baseline(name)).h.shell));
        await r.h.move();
        expect(await logOf(r.h.shell)).toEqual(before);
        expect(r.h.screen()).toEqual(screen);
      },
      SLOW,
    );
  }

  it('state_round_trip_keeps_command_outputs：所有者的命令（有 C、没有 C、一次粘贴两行、还在运行的）、read_terminal 的新内容也一样', async () => {
    const go = async (moving: boolean) => {
      const h = await ready('hook');
      h.shell.ownerInput('ls\r');
      await h.out(`ls\r\n${CM}a.txt\r\n${PM(0)}$ `);
      h.shell.ownerInput('pwd\rid\r');
      await h.out(`pwd\r\n${CM}/root\r\n${PM(0)}$ id\r\n${CM}uid=0\r\n${PM(0)}$ `);
      // 没有 C 标记的（bash 4.4 以前）
      h.shell.ownerInput('uname\r');
      await h.out(`uname\r\nLinux\r\n${PM(0)}$ `);
      // AI 读过了：since 从这里算，前面的命令不再提醒
      await h.shell.readText({ since: true, waitMs: 0, markSeen: true });
      h.shell.ownerInput('tail -f log\r');
      await h.out(`tail -f log\r\n${CM}line 1\r\n`);
      if (moving) await h.move();
      await h.out('line 2\r\n');
      const running = await logOf(h.shell);
      h.shell.ownerInput('\x03');
      await h.out(`^C\r\n${PM(130)}$ `);
      return {
        running,
        log: await logOf(h.shell),
        since: await h.shell.readText({ since: true, waitMs: 0, markSeen: true }),
        screen: h.screen(),
      };
    };
    const a = await go(false);
    expect(a.log.map((o) => [o?.info.command, o?.info.exitCode, o?.output])).toEqual([
      ['ls', 0, ['a.txt']],
      ['pwd', 0, ['/root']],
      ['id', 0, ['uid=0']],
      ['uname', 0, ['Linux']],
      ['tail -f log', 130, ['line 1', 'line 2', '^C']],
    ]);
    expect(a.running[4]).toMatchObject({ info: { state: 'running' }, output: ['line 1', 'line 2'] });
    expect(a.since.lines).toEqual(['tail -f log', 'line 1', 'line 2', '^C', '$']);
    expect(await go(true)).toEqual(a);
  });

  for (const name of FIXTURES) {
    it(
      `running_command_survives_move（${name}）：每条命令输出到一半搬家（含刚发出、还没有输出时，连搬两次），结果与不搬时逐字相同`,
      async () => {
        const base = await baseline(name);
        const m = await replayMoving(name, (_c, i) => (i === -1 || i === 1 || i % 10 === 5 ? 1 : i === 2 ? 2 : 0));
        expect(m.moved).toBeGreaterThan(20);
        expect(m.results).toEqual(base.results);
        expect(m.h.screen()).toEqual(base.h.screen());
        expect(await logOf(m.h.shell)).toEqual(await logOf(base.h.shell));
        // 搬家没有往服务器多发任何东西
        expect(m.h.sent).toEqual([]);
      },
      SLOW,
    );
  }

  it('running_command_survives_move：按安静判断的也一样', async () => {
    const go = async (moving: boolean) => {
      const h = await ready('quiet');
      const run = runAcross(h, 'uptime', 60_000);
      expect(await h.nextSent()).toBe('uptime\r');
      await h.out('uptime\r\n');
      h.clock.advance(1000);
      if (moving) await h.move();
      await h.out(' 10:00 up 3 days\r\n$ ');
      h.clock.advance(AI_TIMING.quietDone);
      return { result: await run, log: await logOf(h.shell) };
    };
    const a = await go(false);
    expect(a.result).toEqual({ kind: 'done', exitCode: null, output: [' 10:00 up 3 days'], scrolledOut: false });
    expect(await go(true)).toEqual(a);
  });

  it('running_command_survives_move：命令在备用屏幕里（less、vim 这类）时搬家，退出备用屏幕后结果与不搬时相同', async () => {
    const go = async (moves: number) => {
      const h = await ready('hook');
      h.shell.ownerInput('echo before\r');
      await h.out(`echo before\r\n${CM}before\r\n${PM(0)}$ `);
      h.sent.splice(0);
      const run = runAcross(h, 'journalctl', 60_000);
      expect(await h.nextSent()).toBe('journalctl\r');
      await h.out(`journalctl\r\n${CM}\x1b[?1049h\x1b[Hpage 1\r\npage 2`);
      // 命令运行中 AI 读了一次终端：since 的位置记在备用屏幕上
      const read = await h.shell.readText({ since: true, waitMs: 0, markSeen: true });
      for (let i = 0; i < moves; i++) await h.move();
      await h.out('\r\npage 3');
      const during = await h.shell.readText({ since: true, waitMs: 0, markSeen: false });
      await h.out(`\x1b[?1049lbye\r\n${PM(0)}$ `);
      return { read, during, result: await run, log: await logOf(h.shell), screen: h.screen() };
    };
    const a = await go(0);
    expect(a.result).toMatchObject({ kind: 'done', exitCode: 0, output: ['bye'], scrolledOut: false });
    expect(await go(1)).toEqual(a);
    expect(await go(2)).toEqual(a);
  });

  it('run_timeout_counts_from_the_first_deadline：搬家后按剩余时间等，到最初的时限返回 running，输出与不搬时相同', async () => {
    const go = async (moving: boolean) => {
      const h = await ready('hook');
      let result: RunOutcome | null = null;
      const run = runAcross(h, 'make', 5000).then((r) => (result = r));
      expect(await h.nextSent()).toBe('make\r');
      await h.out(`make\r\n${CM}step 1\r\n`);
      h.clock.advance(3000);
      if (moving) await h.move();
      await h.out('step 2\r\n');
      h.clock.advance(1999);
      await h.flush();
      await tick();
      expect(result).toBeNull();
      h.clock.advance(1);
      await run;
      return result;
    };
    const a = await go(false);
    expect(a).toEqual({ kind: 'running', output: ['step 1', 'step 2'], scrolledOut: false });
    expect(await go(true)).toEqual(a);
  });

  it('command_finishing_right_after_resume_is_kept_for_late_wait：接上后先到完成标记，后来的 runWait 照样取到；编号接着排', async () => {
    const h = await ready('hook');
    expect(await h.shell.runStart('echo hi')).toEqual({ kind: 'started', run: 1 });
    const wait = caught(h.shell.runWait(1, 60_000));
    await h.out(`echo hi\r\n${CM}hi\r\n`);
    await h.move();
    expect(await wait).toBeInstanceOf(AiMoved);
    await h.out(`${PM(0)}$ `);
    expect(h.shell.commandRunning).toBe(false);
    const done = { kind: 'done', exitCode: 0, output: ['hi'], scrolledOut: false };
    expect(await h.shell.runWait(1, 60_000)).toEqual(done);
    expect(await h.shell.runWait(1, 0)).toEqual(done);
    h.sent.splice(0);
    expect(await h.shell.runStart('ls')).toEqual({ kind: 'started', run: 2 });
  });

  it('marker_before_resume_is_not_lost：排着的输出比 resume 先到，完成标记照样认（钩子、逐条标记）', async () => {
    const h = await ready('hook');
    await h.shell.runStart('make');
    await h.out(`make\r\n${CM}built\r\n`);
    await h.move({ before: `done\r\n${PM(2)}$ ` });
    expect(await h.shell.runWait(1, 1000)).toEqual({ kind: 'done', exitCode: 2, output: ['built', 'done'], scrolledOut: false });
    expect(h.shell.phase).toBe('ready');
    expect(h.shell.busyReason()).toBeNull();

    const m = await ready('marker');
    await m.shell.runStart('make');
    await m.out(`make; printf …\r\nbuilt\r\n`);
    await m.move({ before: `${DM(0)}$ ` });
    expect(await m.shell.runWait(1, 1000)).toEqual({ kind: 'done', exitCode: 0, output: ['built'], scrolledOut: false });
  });

  it('export_waits_for_install_window：settled() 在等安静、探测、安装时不兑现，装完才兑现；这期间导出报错，状态机照常', async () => {
    const h = harness();
    await h.shell.settled();
    h.shell.attach(h.send);
    let settled = false;
    void h.shell.settled().then(() => (settled = true));
    await h.out('$ ');
    await tick();
    expect(h.shell.phase).toBe('settling');
    expect(settled).toBe(false);
    expect(() => h.shell.exportState()).toThrow();
    h.clock.advance(AI_TIMING.settleQuiet);
    expect(await h.nextSent()).toBe(probeLine(TOKEN));
    await tick();
    expect(settled).toBe(false);
    await h.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    expect(await h.nextSent()).toBe(installLine(TOKEN));
    await tick();
    expect(h.shell.phase).toBe('installing');
    expect(settled).toBe(false);
    await h.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    await tick();
    expect(settled).toBe(true);
    expect(h.shell.mode).toBe('hook');
    await h.shell.settled();

    // 装钩子期间断开：也兑现，不报错
    const u = harness();
    u.shell.attach(u.send);
    const p = u.shell.settled();
    u.shell.detach('连接已断开');
    await expect(p).resolves.toBeUndefined();
  });

  it('restored_shell_runs_next_command_without_reinstalling：搬过去不探测、不装钩子，口令原样带过去', async () => {
    for (const mode of ['hook', 'marker'] as const) {
      const h = await ready(mode);
      const state = await h.move();
      expect(state.token).toBe(TOKEN);
      expect(h.shell.token).toBe(TOKEN);
      expect(h.shell.phase).toBe('ready');
      expect(h.shell.mode).toBe(mode);
      // 多调一次 resume 也不重新装
      h.shell.resume(h.send);
      h.clock.advance(AI_TIMING.settleMax + AI_TIMING.markerWait * 2);
      await tick();
      expect(h.sent).toEqual([]);
      const run = h.shell.run('echo hi', 5000);
      expect(await h.nextSent()).toBe(mode === 'hook' ? 'echo hi\r' : markerInput('echo hi', TOKEN, '?'));
      // 别的口令的标记不认
      await h.out(`\x1b]7797;ffffffffffffffff;${mode === 'hook' ? 'P' : 'D'};9\x07`);
      expect(h.shell.commandRunning).toBe(true);
      await h.out(mode === 'hook' ? `echo hi\r\n${CM}hi\r\n${PM(0)}$ ` : `echo hi; printf …\r\nhi\r\n${DM(0)}$ `);
      expect(await run).toMatchObject({ kind: 'done', exitCode: 0, output: ['hi'] });
    }
  });

  it('export_when_off_keeps_command_log：断开的 AI 标签页也能搬，命令记录还在，重连时照常重新装钩子；停止使用后导出为 null', async () => {
    const h = await ready('hook');
    h.shell.ownerInput('ls\r');
    await h.out(`ls\r\n${CM}a.txt\r\n${PM(0)}$ `);
    h.shell.detach('连接已断开：网络中断');
    const before = await logOf(h.shell);
    const state = await h.move();
    expect(state.phase).toBe('off');
    expect(h.shell.phase).toBe('off');
    expect(await logOf(h.shell)).toEqual(before);
    expect(before[0]).toMatchObject({ info: { command: 'ls', state: 'done' }, output: ['a.txt'] });
    await expect(h.shell.whenReady()).rejects.toThrow(AiError);
    // 重连：新连接上没有钩子，照常探测、安装（误调 resume 也一样）
    h.sent.splice(0);
    h.shell.resume(h.send);
    expect(h.shell.phase).toBe('settling');
    await h.out('$ ');
    h.clock.advance(AI_TIMING.settleQuiet);
    expect(await h.nextSent()).toBe(probeLine(TOKEN));

    const u = await ready('hook');
    u.shell.dispose('用户已停止 AI 使用该会话');
    expect(u.shell.exportState()).toBeNull();
  });

  it('scrolled_out_positions_stay_scrolled_out：搬之前已滚出缓冲区的位置搬过去仍按滚出处理；新终端回滚区小、开头少了几行，按最后一行换算的位置照样对得上', async () => {
    const go = async (moving: boolean, into?: Partial<Size>) => {
      const h = await ready('hook', { rows: 5, scrollback: 20 });
      h.shell.ownerInput('ls\r');
      await h.out(`ls\r\n${CM}a.txt\r\n${PM(0)}$ `);
      await h.shell.readText({ since: true, waitMs: 0, markSeen: true });
      h.shell.ownerInput('seq 1 30\r');
      await h.out(`seq 1 30\r\n${CM}${SEQ.slice(0, 30).join('\r\n')}\r\n${PM(0)}$ `);
      h.shell.ownerInput('echo hi\r');
      await h.out(`echo hi\r\n${CM}hi\r\n${PM(0)}$ `);
      if (moving) await h.move({ into });
      return { log: await logOf(h.shell), since: await h.shell.readText({ since: true, waitMs: 0, markSeen: false }) };
    };
    const a = await go(false);
    expect(a.log[0]).toMatchObject({ info: { command: 'ls' }, output: [], gone: true });
    expect(a.log[1]).toMatchObject({ info: { command: 'seq 1 30' }, scrolledOut: true, gone: false });
    expect(a.log[2]).toMatchObject({ info: { command: 'echo hi' }, output: ['hi'], scrolledOut: false });
    expect(a.since.scrolledOut).toBe(true);
    expect(await go(true)).toEqual(a);
    const small = await go(true, { scrollback: 10 });
    expect(small.log[0]).toEqual(a.log[0]);
    expect(small.log[2]).toEqual(a.log[2]);
    expect(small.log[1]).toMatchObject({ scrolledOut: true });
  });

  it('pending_read_with_wait_rejects_with_AiMoved：导出后等着的读取、runWait 马上以 AiMoved 结束，之后的调用也是；原终端里不写任何提示', async () => {
    const h = await ready('hook');
    const old = h.shell;
    const oldTerm = h.term;
    const read = caught(old.read(5, 30_000));
    const readText = caught(old.readText({ since: true, waitMs: 30_000, markSeen: true }));
    await tick();
    const screen = tailLines(oldTerm.buffer.active, 100);
    await h.move();
    // 不拨钟：不等到 30 秒
    expect(await read).toBeInstanceOf(AiMoved);
    expect(await readText).toEqual(new AiMoved());
    expect((await readText as Error).message).toBe('会话已移到其他窗口');
    expect(tailLines(oldTerm.buffer.active, 100)).toEqual(screen);
    await expect(old.runStart('ls')).rejects.toBeInstanceOf(AiMoved);
    await expect(old.run('ls', 1000)).rejects.toBeInstanceOf(AiMoved);
    await expect(old.runWait(1, 1000)).rejects.toBeInstanceOf(AiMoved);
    await expect(old.listCommands()).rejects.toBeInstanceOf(AiMoved);
    await expect(old.commandOutput(1)).rejects.toBeInstanceOf(AiMoved);
    await expect(old.input('x')).rejects.toBeInstanceOf(AiMoved);
    await expect(old.whenReady()).rejects.toBeInstanceOf(AiMoved);
    expect(() => old.exportState()).toThrow();
    // 晚到的调用不伤新位置
    old.ownerInput('x');
    old.detach('连接已断开');
    old.dispose('用户已关闭该 AI 标签页');
    expect(h.sent).toEqual([]);
    expect(h.shell.phase).toBe('ready');
    expect(await h.shell.read(5, 0)).toEqual(['Welcome', '$']);

    // 命令在跑：等着的 runWait、带等待的读取同样以 AiMoved 结束
    const s = await h.shell.runStart('sleep 100');
    expect(s.kind).toBe('started');
    const before = h.shell;
    const wait = caught(before.runWait(1, 60_000));
    const read2 = caught(before.read(5, 30_000));
    await h.move();
    expect(await wait).toBeInstanceOf(AiMoved);
    expect(await read2).toBeInstanceOf(AiMoved);
    expect(h.shell.commandRunning).toBe(true);
  });
});

// ---------- 2026-12-16 评审修复（docs/specs/ai-channel.md「判断终端忙不忙」「调用作废」） ----------

describe('“不显示”窗口里大量输出（评审第 5 条）', () => {
  it('标记一个字节一个字节地来也认得；中间夹了别的转义序列、内容过长的不算', () => {
    const text = `a\x1b]7797;${TOKEN};S;/bin/zsh\x07b\x1b]7797;${TOKEN};P;3\x1b\\c\x1b]7797;\x1b]7797;${TOKEN};N\x07`;
    const bytes = enc.encode(text);
    const sc = new MarkerScanner(TOKEN);
    const got: { event: string; param: string; end: number }[] = [];
    for (const b of bytes) got.push(...sc.feed(Uint8Array.of(b)));
    expect(got).toEqual(scanMarkers(bytes, TOKEN));
    expect(got.map((m) => [m.event, m.param])).toEqual([
      ['S', '/bin/zsh'],
      ['P', '3'],
      ['N', ''],
    ]);
    // end 是标记之后的位置（从第一个字节算）
    expect(got[0]!.end).toBe(text.indexOf('\x07') + 1);
    expect(got[2]!.end).toBe(bytes.length);
    // 内容超过 4096 字节的不是我们的标记，之后的照样找得到
    const long = enc.encode(`\x1b]7797;${'x'.repeat(5000)}\x07\x1b]7797;${TOKEN};P;0\x07`);
    expect(scanMarkers(long, TOKEN).map((m) => m.event)).toEqual(['P']);
  });

  it('攒着的超过 1 MiB：和超时一样放弃窗口，攒着的原样补写；之后照常写进终端、不再攒', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    expect(await t.nextSent()).toBe(probeLine(TOKEN));
    const line = enc.encode(`${'y'.repeat(1022)}\r\n`);
    const started = performance.now();
    let chunks = 0;
    while (t.shell.phase === 'probing') {
      t.shell.output(line, () => {});
      chunks++;
      if (chunks > 2 * (HELD_MAX / line.length)) break;
    }
    // 1 MiB 多一点就放弃：探测还没回应，和探测超时一样按安静判断
    expect(chunks).toBe(HELD_MAX / line.length + 1);
    expect(t.shell.phase).toBe('ready');
    expect(t.shell.mode).toBe('quiet');
    // 再来的输出直接写进终端
    for (let i = 0; i < 1024; i++) t.shell.output(line, () => {});
    await t.flush();
    // 每块只看新来的字节：以前每块都从头重扫，攒到 1 MiB 左右就要卡上十几秒
    expect(performance.now() - started).toBeLessThan(5000);
    // 攒着的、之后来的都写进了终端（回滚区 5000 行，每行折成 13 行，留得下 380 多行）
    const screen = t.screen();
    expect(screen.filter((l) => /^y{1022}$/.test(l)).length).toBeGreaterThan(380);
  });

  it('装钩子时超过 1 MiB：探测已回应，降到逐条标记', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    expect(await t.nextSent()).toBe(installLine(TOKEN));
    const chunk = new Uint8Array(64 * 1024).fill(0x7a);
    for (let i = 0; i <= HELD_MAX / chunk.length && t.shell.phase === 'installing'; i++) t.shell.output(chunk, () => {});
    expect(t.shell.phase).toBe('ready');
    expect(t.shell.mode).toBe('marker');
  });
});

describe('钩子模式的多行命令（评审第 4 条）', () => {
  it('多行命令包成一组 { … } 敲进去，单行的照旧', () => {
    expect(hookGroupInput('ls -l')).toBe('ls -l\r');
    expect(hookGroupInput('sleep 1\necho two\n')).toBe('{ sleep 1\recho two\r}\r');
    expect(hookGroupInput("cat <<'EOF'\n}\nEOF")).toBe("{ cat <<'EOF'\r}\rEOF\r}\r");
  });

  it('整组跑完才算结束：第一行的输出、第二行的输出都在，命令记录只记一条', async () => {
    const h = await ready('hook');
    const run = h.shell.run('sleep 1\necho two', 60_000);
    expect(await h.nextSent()).toBe('{ sleep 1\recho two\r}\r');
    await h.out(`{ sleep 1\r\ncursh> echo two\r\ncursh> }\r\n${CM}one\r\ntwo\r\n${PM(0)}$ `);
    expect(await run).toEqual({ kind: 'done', exitCode: 0, output: ['one', 'two'], scrolledOut: false });
    const list = await h.shell.listCommands();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ by: 'ai', command: 'sleep 1\necho two', exitCode: 0, state: 'done' });
  });
});

describe('逐条标记模式下 Ctrl+C（评审第 3 条）', () => {
  it('结束标记被一起丢掉：回到原来的提示符算结束，退出码未知；下一条命令照常执行', async () => {
    const h = await ready('marker');
    const run = h.shell.run('sleep 30', 60_000);
    expect(await h.nextSent()).toBe(markerInput('sleep 30', TOKEN, '?'));
    await h.out('sleep 30; printf …\r\n');
    h.shell.ownerInput('\x03');
    expect(await h.nextSent()).toBe('\x03');
    await h.out('^C\r\n$ ');
    h.clock.advance(AI_TIMING.quietDone);
    expect(await run).toEqual({ kind: 'done', exitCode: null, output: ['^C'], scrolledOut: false });
    expect(h.shell.busyReason()).toBeNull();
    const next = h.shell.run('echo ok', 60_000);
    expect(await h.nextSent()).toBe(markerInput('echo ok', TOKEN, '?'));
    await h.out(`echo ok; printf …\r\nok\r\n${DM(0)}$ `);
    expect(await next).toMatchObject({ kind: 'done', exitCode: 0, output: ['ok'] });
    const list = await h.shell.listCommands();
    expect(list.map((c) => [c.command, c.exitCode, c.state])).toEqual([
      ['sleep 30', null, 'done'],
      ['echo ok', 0, 'done'],
    ]);
  });

  it('没回到提示符（程序接住了 Ctrl+C、还在等输入）就接着等；结束标记照样来的照常收', async () => {
    const h = await ready('marker');
    const run = h.shell.runStart('python3');
    await h.nextSent();
    await h.out('python3; printf …\r\n>>> ');
    await h.shell.input('\x03');
    await h.out('\r\nKeyboardInterrupt\r\n>>> ');
    h.clock.advance(AI_TIMING.quietDone * 3);
    await h.flush();
    expect(await run).toEqual({ kind: 'started', run: 1 });
    expect(h.shell.commandRunning).toBe(true);
    expect(h.shell.busyReason()).toBe('上一条命令仍在运行');
    // 退出 python：那句 printf 照常执行
    await h.shell.input('\x04');
    await h.out(`\r\n${DM(0)}$ `);
    expect(h.shell.commandRunning).toBe(false);
    expect(await h.shell.runWait(1, 0)).toMatchObject({ kind: 'done', exitCode: 0 });
  });

  it('钩子模式不受影响：Ctrl+C 后照常等提示符标记', async () => {
    const h = await ready('hook');
    const run = h.shell.run('sleep 30', 60_000);
    await h.nextSent();
    h.shell.ownerInput('\x03');
    await h.out(`sleep 30\r\n${CM}^C\r\n`);
    h.clock.advance(AI_TIMING.quietDone * 3);
    expect(h.shell.commandRunning).toBe(true);
    await h.out(`${PM(130)}$ `);
    expect(await run).toMatchObject({ kind: 'done', exitCode: 130 });
  });
});

describe('第 2、3 档判断忙不忙（评审第 2 条）', () => {
  it('认提示符：一样的算；只有中间一段（目录、退出码、时间）不同的也算；结尾符号不同、程序的提示符不算', () => {
    expect(samePrompt('$', '$')).toBe(true);
    expect(samePrompt('kai@web:/var/log$', 'kai@web:~$')).toBe(true);
    expect(samePrompt('[kai@web tmp]$', '[kai@web ~]$')).toBe(true);
    expect(samePrompt('/tmp $', '~ $')).toBe(true);
    expect(samePrompt('[130] $', '[0] $')).toBe(true);
    expect(samePrompt('^C$', '$')).toBe(true);
    expect(samePrompt('mysql>', 'kai@web:~$')).toBe(false);
    expect(samePrompt('[sudo] password for kai:', 'kai@web:~$')).toBe(false);
    expect(samePrompt('>>>', '$')).toBe(false);
    expect(samePrompt('postgres=#', 'root@web:~#')).toBe(false);
    expect(samePrompt('', '$')).toBe(false);
    expect(samePrompt('kai@web:~/my dir$', 'kai@web:~$')).toBe(false);
    expect(looksLikePrompt('bash-4.2$')).toBe(true);
    expect(looksLikePrompt('root@web:~#')).toBe(true);
    expect(looksLikePrompt('>')).toBe(false);
    expect(looksLikePrompt('    ->')).toBe(false);
    expect(looksLikePrompt('Current password:')).toBe(false);
    expect(looksLikePrompt('')).toBe(false);
  });

  it('第 2 档：开着全屏程序、在等密码、开着 mysql、命令没有输出地在跑都算忙；回到提示符（换了目录也一样）不忙', async () => {
    const h = await ready('marker');
    // 先跑一条 AI 命令，提示符带目录
    const first = h.shell.run('true', 60_000);
    await h.nextSent();
    await h.out(`true; printf …\r\n${DM(0)}kai@web:~$ `);
    expect(await first).toMatchObject({ kind: 'done', exitCode: 0 });
    h.sent.splice(0);
    const busy = async (reason: string | null) => {
      await h.flush();
      // 所有者的按键照常发给服务器，这里不管
      h.sent.splice(0);
      expect(h.shell.busyReason()).toBe(reason);
      if (reason) expect(await h.shell.run('ls', 1000)).toMatchObject({ kind: 'busy', reason });
      expect(h.sent).toEqual([]);
    };
    // vim：备用屏幕
    h.shell.ownerInput('vim a.txt\r');
    await h.out('vim a.txt\r\n\x1b[?1049h\x1b[H\x1b[2J~\r\n~\r\n"a.txt" 0L, 0B');
    await busy('终端中有全屏程序正在运行');
    h.shell.ownerInput(':q\r');
    await h.out('\x1b[?1049lkai@web:~$ ');
    await busy(null);
    // sudo 在等密码
    h.shell.ownerInput('sudo ls\r');
    await h.out('sudo ls\r\n[sudo] password for kai: ');
    await busy('终端中可能有程序正在运行或等待输入');
    h.shell.ownerInput('secret\r');
    await h.out('\r\nfile\r\nkai@web:~$ ');
    await busy(null);
    // mysql
    h.shell.ownerInput('mysql\r');
    await h.out('mysql\r\nWelcome to the MySQL monitor.\r\n\r\nmysql> ');
    await busy('终端中可能有程序正在运行或等待输入');
    h.shell.ownerInput('exit\r');
    await h.out('exit\r\nBye\r\nkai@web:~$ ');
    await busy(null);
    // 没有输出、一直在跑：光标停在空行开头
    h.shell.ownerInput('sleep 100\r');
    await h.out('sleep 100\r\n');
    await busy('终端中可能有程序正在运行或等待输入');
    h.shell.ownerInput('\x03');
    await h.out('^C\r\nkai@web:~$ ');
    await busy(null);
    // 换了目录：提示符变了也认得
    h.shell.ownerInput('cd /var/log\r');
    await h.out('cd /var/log\r\nkai@web:/var/log$ ');
    await busy(null);
    const run = h.shell.run('pwd', 60_000);
    expect(await h.nextSent()).toBe(markerInput('pwd', TOKEN, '?'));
    await h.out(`pwd; printf …\r\n/var/log\r\n${DM(0)}kai@web:/var/log$ `);
    expect(await run).toMatchObject({ kind: 'done', exitCode: 0, output: ['/var/log'] });
  });

  it('第 2 档：结束标记之后提示符接在输出后面（输出没以换行结尾），只把标记之后的当提示符', async () => {
    const h = await ready('marker');
    const run = h.shell.run('printf abc', 60_000);
    await h.nextSent();
    await h.out(`printf abc; printf …\r\nabc${DM(0)}$ `);
    expect(await run).toMatchObject({ kind: 'done', output: ['abc'] });
    h.shell.ownerInput('ls\r');
    await h.out('ls\r\na.txt\r\n$ ');
    expect(h.shell.busyReason()).toBeNull();
  });

  it('第 3 档：还没认出提示符时看像不像（强制改密码、跳板机菜单算忙）；认出来以后和第 2 档一样比', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('Password expired. Change now.\r\nCurrent password: ');
    t.clock.advance(AI_TIMING.settleQuiet);
    await t.nextSent();
    t.clock.advance(AI_TIMING.markerWait);
    await t.flush();
    expect(t.shell.mode).toBe('quiet');
    expect(await t.shell.run('ls', 1000)).toMatchObject({ kind: 'busy', reason: '终端中可能有程序正在运行或等待输入' });
    expect(t.sent).toEqual([]);
    await t.out('\r\nLast login: today\r\nkai@web:~$ ');
    const run = t.shell.run('uptime', 60_000);
    expect(await t.nextSent()).toBe('uptime\r');
    await t.out('uptime\r\n 10:00 up 3 days\r\nkai@web:~$ ');
    t.clock.advance(AI_TIMING.quietDone);
    expect(await run).toMatchObject({ kind: 'done', output: [' 10:00 up 3 days'] });
    t.shell.ownerInput('top\r');
    await t.out('top\r\n\x1b[?1049h\x1b[Htop - 10:00:01');
    expect(t.shell.busyReason()).toBe('终端中有全屏程序正在运行');
    t.shell.ownerInput('q');
    await t.out('\x1b[?1049lkai@web:~$ ');
    expect(t.shell.busyReason()).toBeNull();
    t.shell.ownerInput('mysql\r');
    await t.out('mysql\r\nmysql> ');
    expect(t.shell.busyReason()).toBe('终端中可能有程序正在运行或等待输入');
  });

  it('第 1 档开着全屏程序同样算忙', async () => {
    const h = await ready('hook');
    h.shell.ownerInput('vim\r');
    await h.out(`vim\r\n${CM}\x1b[?1049h~`);
    expect(h.shell.busyReason()).toBe('终端中有全屏程序正在运行');
  });

  it('搬家带上认出的提示符和“接下来是提示符”', async () => {
    const h = await ready('marker');
    const run = h.shell.run('true', 60_000);
    await h.nextSent();
    await h.out(`true; printf …\r\n${DM(0)}kai@web:~$ `);
    await run;
    await h.move();
    expect(h.shell.busyReason()).toBeNull();
    h.shell.ownerInput('cd /tmp\r');
    await h.out('cd /tmp\r\nkai@web:/tmp$ ');
    expect(h.shell.busyReason()).toBeNull();
    await h.move();
    h.shell.ownerInput('mysql\r');
    await h.out('mysql\r\nmysql> ');
    expect(h.shell.busyReason()).toBe('终端中可能有程序正在运行或等待输入');
  });

  it('搬家带上“按过 Ctrl+C”：到新窗口里回到提示符照样算结束', async () => {
    const h = await ready('marker');
    const run = runAcross(h, 'sleep 30', 60_000);
    await h.nextSent();
    await h.out('sleep 30; printf …\r\n');
    h.shell.ownerInput('\x03');
    await h.move();
    await h.out('^C\r\n$ ');
    h.clock.advance(AI_TIMING.quietDone);
    expect(await run).toMatchObject({ kind: 'done', exitCode: null, output: ['^C'] });
  });
});

describe('调用作废（评审第 1 条，状态机这一层）', () => {
  it('发命令、送按键之前已作废：不往终端里写，抛 AiCancelled', async () => {
    const h = await ready('hook');
    const ctl = new AbortController();
    ctl.abort();
    await expect(h.shell.runStart('rm -rf /tmp/x', undefined, ctl.signal)).rejects.toBeInstanceOf(AiCancelled);
    await expect(h.shell.run('rm -rf /tmp/x', 1000, undefined, ctl.signal)).rejects.toBeInstanceOf(AiCancelled);
    await expect(h.shell.input('y\r', ctl.signal)).rejects.toBeInstanceOf(AiCancelled);
    expect(h.sent).toEqual([]);
    expect(await h.shell.listCommands()).toEqual([]);
  });

  it('等钩子装好的时候作废：装好以后也不写', async () => {
    const t = setup();
    t.shell.attach((s) => t.sent.push(s));
    await t.out('$ ');
    t.clock.advance(AI_TIMING.settleQuiet);
    expect(await t.nextSent()).toBe(probeLine(TOKEN));
    const ctl = new AbortController();
    let sent = false;
    const run = caught(t.shell.run('reboot', 1000, () => (sent = true), ctl.signal));
    const input = caught(t.shell.input('y', ctl.signal));
    ctl.abort();
    await t.out(`\x1b]7797;${TOKEN};S;/bin/bash\x07`);
    expect(await t.nextSent()).toBe(installLine(TOKEN));
    await t.out(`\x1b]7797;${TOKEN};P;0\x07$ `);
    expect(await run).toBeInstanceOf(AiCancelled);
    expect(await input).toBeInstanceOf(AiCancelled);
    expect(sent).toBe(false);
    expect(t.sent).toEqual([]);
  });

  it('命令已经发出去以后作废：不再等结果，命令照常跑完', async () => {
    const h = await ready('hook');
    const ctl = new AbortController();
    const run = h.shell.run('sleep 5', 60_000, undefined, ctl.signal);
    expect(await h.nextSent()).toBe('sleep 5\r');
    ctl.abort();
    await expect(run).rejects.toBeInstanceOf(AiCancelled);
    expect(h.shell.commandRunning).toBe(true);
    await h.out(`sleep 5\r\n${CM}${PM(0)}$ `);
    expect(h.shell.commandRunning).toBe(false);
  });
});
