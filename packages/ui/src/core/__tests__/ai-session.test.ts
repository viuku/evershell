import type { Terminal } from '@xterm/xterm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ConnectOptions, SecretStore, ShellHandlers, SshBackend, SshSession } from '../../types';
import { AI_TIMING, installLine, probeLine, tailLines } from '../ai-shell';
import { SessionManager } from '../session-manager';

// AI 标签页接在真的 SessionManager 上：输出经过状态机、所有者的按键经过状态机、关标签和断开时等着的请求得到答复。
// shell 用一个照 bash 回答探测和安装的替身；状态机本身用录下来的真实字节流测（ai-shell.test.ts）

beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

const dec = new TextDecoder();
const enc = new TextEncoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function memorySecrets(): SecretStore {
  return { available: false, get: async () => null, set: async () => {}, remove: async () => {} };
}

function setup() {
  const writes: string[] = [];
  let handlers: ShellHandlers | null = null;
  let closed = 0;
  let token = '';
  const backend = {
    secrets: memorySecrets(),
    async connect(_opts: ConnectOptions, h: ShellHandlers): Promise<SshSession> {
      handlers = h;
      setTimeout(() => h.onData(enc.encode('Welcome\r\n$ ')), 5);
      return {
        hostKeyFingerprint: 'SHA256:test',
        write(data: Uint8Array) {
          const s = dec.decode(data);
          writes.push(s);
          // 照 bash 回答探测、安装
          if (s === probeLine(token)) h.onData(enc.encode(`${s}\n\x1b]7797;${token};S;/bin/bash\x07$ `));
          else if (s === installLine(token)) h.onData(enc.encode(`…\r\n\x1b]7797;${token};P;0\x07$ `));
        },
        ack() {},
        resize() {},
        close: () => void closed++,
        watchMonitor: () => () => {},
        setMonitorDetail() {},
        systemInfo: () => new Promise(() => {}),
        homeDir: () => Promise.reject(new Error('测试里不列目录')),
      } as unknown as SshSession;
    },
  } as unknown as SshBackend;
  const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
  const internals = manager as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, { term: Terminal }> };
  const id = manager.openSession(
    { serverId: 'srv_a', name: 'web', host: 'web.example', port: 22, user: 'root', auth: { type: 'password', password: 'x' } },
    null,
    { client: 'Claude Code' },
  );
  token = manager.aiShell(id)!.token;
  void internals.connect(internals.entries.get(id));
  const term = internals.entries.get(id)!.term;
  const info = () => manager.getSnapshot().tabs.find((t) => t.session?.id === id)!.session!;
  const screen = async () => {
    await new Promise<void>((r) => term.write('', r));
    return tailLines(term.buffer.active, 100);
  };
  return { manager, id, term, info, writes, screen, closed: () => closed, emit: (s: string) => handlers!.onData(enc.encode(s)), exit: (r: string) => handlers!.onExit(null, r) };
}

async function ready(t: ReturnType<typeof setup>) {
  await wait(20);
  expect(t.info().status).toBe('connected');
  await wait(AI_TIMING.settleQuiet + 50);
  await t.manager.aiShell(t.id)!.whenReady();
}

describe('AI 标签页接在 SessionManager 上', () => {
  it('连上后装钩子，回显不显示；命令写进去，结果从终端里取', async () => {
    const t = setup();
    expect(t.info().ai).toEqual({ client: 'Claude Code' });
    expect(t.manager.aiSessionFor('srv_a')?.id).toBe(t.id);
    await ready(t);
    expect(t.manager.aiShell(t.id)!.mode).toBe('hook');
    expect(await t.screen()).toEqual(['Welcome', '$']);
    const run = t.manager.aiShell(t.id)!.run('uptime', 5000);
    await wait(5);
    expect(t.writes.at(-1)).toBe('uptime\r');
    t.emit(`uptime\r\n up 3 days\r\n\x1b]7797;${t.manager.aiShell(t.id)!.token};P;0\x07$ `);
    expect(await run).toEqual({ kind: 'done', exitCode: 0, output: [' up 3 days'], scrolledOut: false });
  });

  it('所有者在终端里敲的字照常发出去，并算进“有未发送的输入”', async () => {
    const t = setup();
    await ready(t);
    t.term.input('ls', true);
    expect(t.writes.at(-1)).toBe('ls');
    expect(t.manager.aiShell(t.id)!.busyReason()).toBe('终端中有尚未发送的输入');
    // 命令栏发的也一样
    t.manager.sendCommand(t.id, 'pwd', false);
    expect(t.writes.at(-1)).toBe('pwd');
  });

  it('连接断开、关掉标签：等着的请求马上得到答复', async () => {
    const t = setup();
    await ready(t);
    const run = t.manager.aiShell(t.id)!.run('sleep 99', 60_000);
    await wait(5);
    t.exit('心跳超时');
    await expect(run).rejects.toThrow('连接已断开：心跳超时');

    const u = setup();
    await ready(u);
    const shell = u.manager.aiShell(u.id)!;
    const run2 = shell.run('sleep 99', 60_000);
    await wait(5);
    u.manager.closeTab(u.id);
    await expect(run2).rejects.toThrow('用户已关闭该 AI 标签页');
    expect(u.manager.aiSessionFor('srv_a')).toBeNull();
  });

  it('AI 结束使用：断开、去掉 AI 标志，终端里写一行；停止 AI 使用：连接留着', async () => {
    const t = setup();
    await ready(t);
    t.manager.endAiSession(t.id, 'AI 已结束使用该会话');
    expect(t.closed()).toBe(1);
    expect(t.info()).toMatchObject({ ai: null, status: 'closed' });
    expect((await t.screen()).slice(-2)).toEqual(['[AI 已结束使用]', '[按回车键重新连接]']);
    expect(t.manager.aiShell(t.id)).toBeNull();

    const u = setup();
    await ready(u);
    u.manager.clearAi(u.id, '用户已停止 AI 使用该会话');
    expect(u.info()).toMatchObject({ ai: null, status: 'connected' });
    expect(u.closed()).toBe(0);
    // 变回普通会话：按键直接发
    u.term.input('x', true);
    expect(u.writes.at(-1)).toBe('x');
  });
});
