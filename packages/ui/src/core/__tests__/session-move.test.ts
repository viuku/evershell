import { describe, expect, it } from 'vitest';
import type { MonitorState, OpenSessionOptions, SessionInfo } from '../session-manager';
import {
  closeWindowConfirm,
  decodePack,
  encodePack,
  mainCloseMessage,
  MOVE_BLOCK_TEXT,
  moveBlock,
  PACK_VERSION,
  type RdpPack,
  type SshPack,
} from '../session-move';

function info(over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's3',
    serverId: 'srv-1',
    name: 'web-01',
    host: '203.0.113.11',
    port: 22,
    user: 'root',
    status: 'connected',
    fingerprint: 'SHA256:abc',
    error: null,
    exitCode: null,
    cols: 120,
    rows: 30,
    cwd: '/srv/app',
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

const options: OpenSessionOptions = {
  serverId: 'srv-1',
  name: 'web-01',
  host: '203.0.113.11',
  port: 22,
  user: 'root',
  auth: { type: 'key', privateKey: 'PEM', passphrase: 'pp' },
};

const monitor: MonitorState = {
  snapshot: null,
  net: [{ rx: 1, tx: 2 }],
  netByIface: [[{ iface: 'eth0', rxPerSec: 1, txPerSec: 2 }]],
  ping: [12, 0, 15],
  netTotal: 1,
  pingTotal: 3,
  iface: null,
};

function sshPack(over: Partial<SshPack> = {}): SshPack {
  return {
    v: 1,
    kind: 'ssh',
    ref: 's7',
    info: info(),
    options,
    term: { data: 'line1\r\n\x1b[31mred\x1b[0m\r\n$ ', cols: 120, rows: 30 },
    cwdFromOsc: true,
    shellHost: 'web-01',
    draft: 'tail -f',
    passwordAsked: false,
    files: { cwd: '/srv/app', expanded: ['/srv', '/srv/app'] },
    monitor,
    ai: null,
    ...over,
  };
}

const rdpPack = (): RdpPack => ({
  v: 1,
  kind: 'rdp',
  ref: 'r2',
  info: info({ kind: 'rdp', port: 3389, cols: 0, rows: 0, termType: '', encoding: '', cwd: null }),
  options: { ...options, proto: 'rdp', auth: { type: 'password', password: 'pw' } },
  rdp: {
    facts: { fingerprint: 'SHA256:x', subject: 'CN=win', notAfter: null, tlsVersion: 'TLS 1.3', nla: true, width: 1280, height: 800 },
    tab: { width: 1280, height: 800, fingerprint: 'SHA256:x', tlsVersion: 'TLS 1.3', nla: true, reconnect: null, clipboardShared: true, display: 'fit', scale: 100, quality: 'smooth', resolution: { size: 'fixed', width: 1920, height: 1080 } },
    pointer: { kind: 'default' },
    toolbar: null,
    trustOnce: '',
    scale: 1,
  },
});

describe('包的编码', () => {
  it('encodePack / decodePack 往返相等（SSH、远程桌面、没连着的）', () => {
    expect(PACK_VERSION).toBe(1);
    for (const pack of [sshPack(), sshPack({ ref: null, files: null, info: info({ status: 'closed' }) }), rdpPack()]) {
      expect(decodePack(encodePack(pack))).toEqual(pack);
    }
  });

  it('版本不对、缺字段、kind 不认识、不是 JSON：返回 null', () => {
    const good = JSON.parse(encodePack(sshPack())) as Record<string, unknown>;
    const bad = (patch: Record<string, unknown>) => JSON.stringify({ ...good, ...patch });
    expect(decodePack(bad({ v: 2 }))).toBeNull();
    expect(decodePack(bad({ kind: 'vnc' }))).toBeNull();
    for (const key of ['ref', 'info', 'options', 'term', 'monitor', 'draft', 'files', 'ai']) {
      const missing = { ...good };
      delete missing[key];
      expect(decodePack(JSON.stringify(missing))).toBeNull();
    }
    expect(decodePack(bad({ term: { data: 'x', cols: 80 } }))).toBeNull();
    expect(decodePack(bad({ info: { ...info(), status: 'weird' } }))).toBeNull();
    // 标签的种类和包的种类要一致
    expect(decodePack(bad({ info: info({ kind: 'rdp' }) }))).toBeNull();
    expect(decodePack(bad({ options: { ...options, auth: { type: 'token' } } }))).toBeNull();
    expect(decodePack(bad({ files: { cwd: '/', expanded: [1] } }))).toBeNull();
    const rdp = JSON.parse(encodePack(rdpPack())) as Record<string, unknown>;
    delete rdp.rdp;
    expect(decodePack(JSON.stringify(rdp))).toBeNull();
    // 远程桌面控制器的状态、AI 的状态机结构不对的包不接
    expect(decodePack(encodePack({ ...rdpPack(), rdp: { anything: 1 } } as unknown as RdpPack))).toBeNull();
    expect(decodePack(encodePack(sshPack({ ai: { v: 2 } } as never)))).toBeNull();
    expect(decodePack('not json')).toBeNull();
    expect(decodePack('null')).toBeNull();
    expect(decodePack('[]')).toBeNull();
  });

  it('用到的旧加密算法、「仅本次允许」跟着包走；结构不对的不接（docs/specs/legacy-algorithms.md）', () => {
    const legacy = [
      { kind: 'kex' as const, name: 'diffie-hellman-group14-sha1' },
      { kind: 'mac' as const, name: 'hmac-sha1' },
    ];
    const pack = sshPack({ info: info({ legacy }), options: { ...options, legacyAlgorithms: true } });
    expect(decodePack(encodePack(pack))).toEqual(pack);
    expect(decodePack(encodePack(sshPack({ options: { ...options, legacyAlgorithms: false } })))).not.toBeNull();

    const good = JSON.parse(encodePack(pack)) as { info: Record<string, unknown>; options: Record<string, unknown> };
    const withInfo = (patch: Record<string, unknown>) => JSON.stringify({ ...good, info: { ...good.info, ...patch } });
    const withOptions = (patch: Record<string, unknown>) => JSON.stringify({ ...good, options: { ...good.options, ...patch } });
    const noLegacy = { ...good.info };
    delete noLegacy.legacy;
    expect(decodePack(JSON.stringify({ ...good, info: noLegacy }))).toBeNull();
    expect(decodePack(withInfo({ legacy: 'kex' }))).toBeNull();
    expect(decodePack(withInfo({ legacy: [{ kind: 'md5', name: 'hmac-md5' }] }))).toBeNull();
    expect(decodePack(withInfo({ legacy: [{ kind: 'kex', name: 1 }] }))).toBeNull();
    expect(decodePack(withInfo({ legacy: [null] }))).toBeNull();
    expect(decodePack(withOptions({ legacyAlgorithms: 'yes' }))).toBeNull();
    expect(decodePack(withOptions({ legacyAlgorithms: null }))).toBeNull();
  });
});

describe('能不能移动', () => {
  it('正在连接（含远程桌面等自动重连）、有传输没完成时不能移，正在连接优先', () => {
    expect(moveBlock({ status: 'connected', rdpWaiting: false, transfers: false })).toBeNull();
    expect(moveBlock({ status: 'closed', rdpWaiting: false, transfers: false })).toBeNull();
    expect(moveBlock({ status: 'error', rdpWaiting: false, transfers: false })).toBeNull();
    expect(moveBlock({ status: 'connecting', rdpWaiting: false, transfers: false })).toBe('connecting');
    expect(moveBlock({ status: 'closed', rdpWaiting: true, transfers: false })).toBe('connecting');
    expect(moveBlock({ status: 'connected', rdpWaiting: false, transfers: true })).toBe('transfer');
    expect(moveBlock({ status: 'connecting', rdpWaiting: false, transfers: true })).toBe('connecting');
  });

  it('提示文字照文案表', () => {
    expect(MOVE_BLOCK_TEXT).toEqual({
      transfer: '文件传输完成后才能移动该会话',
      connecting: '连接建立后才能移动该会话',
      stream: '高性能模式下无法移动该会话，请先切换到标准模式',
    });
  });
});

describe('关窗口的确认', () => {
  it('关小窗：连着、没连着，有没有未保存的文件', () => {
    expect(closeWindowConfirm('web-01', true, [])).toEqual({ title: '关闭窗口', message: '确定要关闭该窗口吗？与 web-01 的连接将断开。' });
    expect(closeWindowConfirm('web-01', false, [])).toEqual({ title: '关闭窗口', message: '确定要关闭该窗口吗？' });
    expect(closeWindowConfirm('web-01', true, ['nginx.conf'])).toEqual({
      title: '关闭窗口',
      message: '确定要关闭该窗口吗？与 web-01 的连接将断开。「nginx.conf」尚未保存。关闭会话后，需重新连接该服务器才能保存。',
    });
    expect(closeWindowConfirm('web-01', false, ['a.txt', 'b.txt'])).toEqual({
      title: '关闭窗口',
      message: '确定要关闭该窗口吗？「a.txt」等 2 个文件尚未保存。关闭会话后，需重新连接该服务器才能保存。',
    });
  });

  it('关主窗口：有没有小窗、有没有连着的会话', () => {
    expect(mainCloseMessage(2, 0)).toBe('确定要关闭窗口吗？当前连接的 2 个会话将断开。');
    expect(mainCloseMessage(0, 0)).toBe('确定要关闭窗口吗？');
    expect(mainCloseMessage(3, 2)).toBe('确定要关闭窗口吗？当前连接的 3 个会话将断开，2 个独立窗口将一并关闭。');
    expect(mainCloseMessage(0, 1)).toBe('确定要关闭窗口吗？1 个独立窗口将一并关闭。');
  });
});
