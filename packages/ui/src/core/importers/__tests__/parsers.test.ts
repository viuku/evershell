import { describe, expect, it } from 'vitest';
import { DEFAULT_RDP } from '../../hosts-store';
import { parseEverShell } from '../evershell';
import { parseFinalShell } from '../finalshell';
import { parseMobaXterm } from '../mobaxterm';
import { parseOpenSsh } from '../openssh';
import { decodeSessionName, parsePuTTY } from '../putty';
import { parseSecureCRT } from '../securecrt';
import { decodeText, parseIni, stripCommonRoot } from '../text';
import type { ImportResult, ImportedServer } from '../types';
import { parseXshell } from '../xshell';
import { loadDir, loadFile, textFile } from './fixtures';

const byName = (r: ImportResult, name: string): ImportedServer => {
  const s = r.servers.find((x) => x.name === name);
  if (!s) throw new Error(`没有 ${name}：${r.servers.map((x) => x.name).join(', ')}`);
  return s;
};

/** 连接所在文件夹的路径，形如 生产/华东 */
const pathOf = (r: ImportResult, s: ImportedServer): string => {
  const parts: string[] = [];
  for (let id = s.parentId; id; ) {
    const f = r.folders.find((x) => x.id === id)!;
    parts.unshift(f.name);
    id = f.parentId;
  }
  return parts.join('/');
};

describe('text helpers', () => {
  it('decodes BOM-less UTF-16LE, UTF-8 and GBK', () => {
    const utf16 = Buffer.from('Host=例子\r\n', 'utf16le');
    expect(decodeText(new Uint8Array(utf16))).toBe('Host=例子\r\n');
    expect(decodeText(new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])))).toBe('Host=例子\r\n');
    expect(decodeText(new TextEncoder().encode('\ufeffabc'))).toBe('abc');
    // GBK 编码的“生产”
    expect(decodeText(Uint8Array.from([0xc9, 0xfa, 0xb2, 0xfa]))).toBe('生产');
  });

  it('strips the selected root folder only when every path shares it', () => {
    const files = [textFile('Sessions/a.xsh', ''), textFile('Sessions/prod/b.xsh', '')];
    expect(stripCommonRoot(files).map((f) => f.path)).toEqual(['a.xsh', 'prod/b.xsh']);
    expect(stripCommonRoot([textFile('a.xsh', ''), textFile('b.xsh', '')]).map((f) => f.path)).toEqual(['a.xsh', 'b.xsh']);
  });

  it('parses ini with ; comments and = in values', () => {
    const s = parseIni('; c\n[A]\nk=v=w\n[B]\nx = 1\n');
    expect(s.map((x) => x.name)).toEqual(['', 'A', 'B']);
    expect(s[1]!.entries.get('k')).toBe('v=w');
    expect(s[2]!.entries.get('x')).toBe('1');
  });
});

describe('FinalShell', () => {
  const r = parseFinalShell(loadDir('finalshell/conn'));

  it('builds folders from parent_id and decrypts passwords', () => {
    expect(r.folders.map((f) => f.name).sort()).toEqual(['华东', '生产']);
    const web = byName(r, 'web-01');
    expect(pathOf(r, web)).toBe('生产/华东');
    expect(web).toMatchObject({ host: '192.0.2.10', port: 22, user: 'root', note: '前端节点', auth: 'password', password: 'Fake-Pass-1234!' });
    const db = byName(r, 'db-01');
    expect(pathOf(r, db)).toBe('生产');
    expect(db).toMatchObject({ port: 2222, user: 'dbadmin', password: '假密码-abc', advanced: { encoding: 'GBK' } });
  });

  it('marks key auth and keeps the key id in the note', () => {
    const bastion = byName(r, 'bastion');
    expect(bastion.auth).toBe('key');
    expect(bastion.password).toBeNull();
    expect(bastion.note).toContain('k9k9k9k9k9k9k9k9');
    expect(bastion.parentId).toBeNull();
  });

  it('reports non-SSH and broken files without failing the import', () => {
    expect(r.servers).toHaveLength(4);
    expect(r.issues.map((i) => i.file).sort()).toEqual(['d4e5f60718293041_connect_config.json', 'e5f6071829304152_connect_config.json']);
    expect(r.issues.find((i) => i.file.startsWith('d4'))!.message).toBe('不是 SSH 或远程桌面连接（conection_type=2）');
    expect(r.issues.find((i) => i.file.startsWith('e5'))!.message).toContain('JSON');
  });

  it('imports remote desktop connections (conection_type 101) with the decrypted password', () => {
    const rdp = {
      conection_type: 101,
      id: 'r1r1r1r1r1r1r1r1',
      name: 'win-pc',
      host: 'win.example',
      user_name: 'Administrator',
      // 和 web-01 同一个加密串，解出来是 Fake-Pass-1234!
      password: 'OhHCBX4pkEsVowU9xIn1UBVPg3QVyR4W',
      description: '家里的电脑',
      parent_id: 'f1b2c3d4e5f60718',
      secret_key_id: 'k1',
      terminal_encoding: 'GBK',
    };
    const withPort = { conection_type: '101', id: 'r2r2r2r2r2r2r2r2', name: 'win-2', host: '198.51.100.7', port: 13389, user_name: 'ops', password: '' };
    const p = parseFinalShell([
      ...loadDir('finalshell/conn'),
      textFile('conn/r1r1r1r1r1r1r1r1_connect_config.json', JSON.stringify(rdp)),
      textFile('conn/r2r2r2r2r2r2r2r2_connect_config.json', JSON.stringify(withPort)),
    ]);
    expect(p.servers).toHaveLength(6);
    const pc = byName(p, 'win-pc');
    expect(pathOf(p, pc)).toBe('生产/华东');
    expect(pc).toMatchObject({
      proto: 'rdp',
      auth: 'password',
      host: 'win.example',
      port: 3389,
      user: 'Administrator',
      note: '家里的电脑',
      password: 'Fake-Pass-1234!',
      keyLabel: null,
      rdp: DEFAULT_RDP,
    });
    // 编码、密钥这些只对 SSH 有意义
    expect(pc.advanced).toBeUndefined();
    expect(byName(p, 'win-2')).toMatchObject({ proto: 'rdp', port: 13389, user: 'ops', password: null, parentId: null });
    expect(p.issues.map((i) => i.file).sort()).toEqual(['d4e5f60718293041_connect_config.json', 'e5f6071829304152_connect_config.json']);
  });

  it('puts orphans at root and warns about undecryptable passwords', () => {
    const orphan = byName(r, 'orphan');
    expect(orphan.parentId).toBeNull();
    expect(orphan.password).toBeNull();
    expect(r.warnings.some((w) => w.includes('orphan') && w.includes('解密失败'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('上级文件夹不在'))).toBe(true);
  });

  it('ignores config.json and complains when nothing is json', () => {
    const extra = parseFinalShell([...loadDir('finalshell/conn'), textFile('config.json', '{"secret_key_list":[],"version":1}')]);
    expect(extra.servers).toHaveLength(4);
    expect(extra.folders).toHaveLength(2);
    expect(parseFinalShell([textFile('readme.txt', 'x')]).issues[0]!.message).toContain('JSON');
  });
});

describe('Xshell', () => {
  const r = parseXshell(loadDir('xshell/Sessions'));

  it('reads host/port/user and keeps sub folders', () => {
    const web = byName(r, 'web-1');
    expect(web).toMatchObject({ host: '192.0.2.10', port: 22, user: 'deploy', note: '前端节点', password: null });
    expect(pathOf(r, web)).toBe('生产');
    const db = byName(r, 'db-1');
    expect(db).toMatchObject({ host: '198.51.100.20', port: 2222, user: 'dbadmin', auth: 'key' });
    expect(db.note).toContain('db-key');
    expect(db.parentId).toBeNull();
  });

  it('skips telnet and warns about saved passwords', () => {
    expect(r.servers).toHaveLength(2);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.message).toContain('TELNET');
    expect(r.warnings.some((w) => w.includes('1 个会话已保存密码'))).toBe(true);
  });

  it('accepts a UTF-16 file and rejects non-session files', () => {
    const utf16 = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[CONNECTION]\r\nHost=203.0.113.9\r\nPort=22\r\nProtocol=SSH\r\n', 'utf16le')]));
    const one = parseXshell([{ path: 'x.xsh', bytes: utf16 }]);
    expect(one.servers[0]).toMatchObject({ name: 'x', host: '203.0.113.9' });
    expect(parseXshell([textFile('a.xsh', '[TERMINAL]\nCodePage=65001\n')]).issues[0]!.message).toContain('[CONNECTION]');
    expect(parseXshell([textFile('a.txt', '')]).issues[0]!.message).toContain('.xsh');
  });
});

describe('MobaXterm', () => {
  const r = parseMobaXterm([loadFile('mobaxterm/sessions.mxtsessions')]);

  it('maps bookmarks sections to folders and reads SSH sessions', () => {
    expect(r.servers).toHaveLength(3);
    const web = byName(r, 'web-01');
    expect(web).toMatchObject({ host: '192.0.2.10', port: 22, user: 'deploy', parentId: null });
    const db = byName(r, 'db-01');
    expect(pathOf(r, db)).toBe('Azure/PRE');
    expect(db).toMatchObject({ host: '198.51.100.20', port: 2222, user: 'dbadmin' });
  });

  it('spots a private key path and skips non-SSH types', () => {
    const bastion = byName(r, 'bastion');
    expect(bastion.auth).toBe('key');
    expect(bastion.keyLabel).toBe('id_ed25519');
    expect(bastion.note).toContain('C:\\Users\\me\\.ssh\\id_ed25519');
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.file).toContain('old-switch');
    expect(r.issues[0]!.message).toContain('98');
  });

  it('complains when there is no bookmarks section', () => {
    expect(parseMobaXterm([textFile('MobaXterm.ini', '[Misc]\nx=1\n')]).issues[0]!.message).toContain('[Bookmarks]');
    expect(parseMobaXterm([textFile('a.txt', '')]).issues[0]!.message).toContain('.mxtsessions');
  });
});

describe('PuTTY', () => {
  const r = parsePuTTY([loadFile('putty/putty-sessions.reg')]);

  it('decodes session names', () => {
    expect(decodeSessionName('prod%20web')).toBe('prod web');
    expect(decodeSessionName('%E8%B7%B3%E6%9D%BF')).toBe('跳板');
    expect(decodeSessionName('plain')).toBe('plain');
  });

  it('falls back to GBK for session names saved by PuTTY on Chinese Windows', () => {
    expect(decodeSessionName('%CC%F8%B0%E5')).toBe('跳板');
    expect(decodeSessionName('%C9%FA%B2%FA%20%B7%FE%CE%F1%C6%F7')).toBe('生产 服务器');
    // UTF-8 解得通的照旧按 UTF-8
    expect(decodeSessionName('%E6%B5%8B%E8%AF%95')).toBe('测试');
    const reg = [
      'Windows Registry Editor Version 5.00',
      '',
      '[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\%B2%E2%CA%D4%20web]',
      '"HostName"="192.0.2.30"',
      '"Protocol"="ssh"',
      '"UserName"="ops"',
      '',
    ].join('\r\n');
    expect(parsePuTTY([textFile('putty-gbk.reg', reg)]).servers.map((s) => s.name)).toEqual(['测试 web']);
  });

  it('reads the UTF-16 .reg export and skips Default Settings / non-ssh', () => {
    expect(r.servers.map((s) => s.name).sort()).toEqual(['db/01', 'prod web', '跳板']);
    expect(byName(r, 'prod web')).toMatchObject({ host: '192.0.2.10', port: 22, user: 'deploy', auth: 'password' });
    const db = byName(r, 'db/01');
    expect(db).toMatchObject({ host: '198.51.100.20', port: 2222, user: 'dbadmin', auth: 'key', keyLabel: 'db.ppk' });
    expect(db.note).toContain('C:\\Users\\me\\keys\\db.ppk');
    expect(byName(r, '跳板').note).toContain('proxy.example.com:3000');
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.message).toContain('serial');
  });

  it('reads unix-style session files and rejects other text', () => {
    const u = parsePuTTY([loadFile('putty/sessions/staging%20api')]);
    expect(u.servers[0]).toMatchObject({ name: 'staging api', host: '203.0.113.7', user: 'ci', auth: 'key', keyLabel: 'staging.ppk' });
    expect(parsePuTTY([textFile('notes.txt', 'hello')]).issues[0]!.message).toContain('不是 PuTTY');
    expect(parsePuTTY([textFile('x.reg', 'Windows Registry Editor Version 5.00\r\n[HKEY_CURRENT_USER\\Software\\Other]\r\n')]).issues[0]!.message).toContain('没有');
  });
});

describe('SecureCRT', () => {
  const r = parseSecureCRT(loadDir('securecrt/Sessions'));

  it('reads hex ports, multi-line descriptions and sub folders', () => {
    const web = byName(r, 'web-1');
    expect(web).toMatchObject({ host: '192.0.2.10', port: 22, user: 'deploy', auth: 'password', note: '前端节点 / 周末不要重启' });
    expect(pathOf(r, web)).toBe('生产');
    const bastion = byName(r, 'bastion');
    expect(bastion).toMatchObject({ host: 'bastion.example.com', port: 2222, user: 'ops', auth: 'key', keyLabel: 'id_ed25519' });
    expect(bastion.note).toContain('corp-jump');
    expect(bastion.note).toContain('/Users/me/.ssh/id_ed25519');
  });

  it('skips Default.ini, __FolderData__.ini and telnet', () => {
    expect(r.servers).toHaveLength(2);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.file).toContain('router.ini');
    expect(r.issues[0]!.message).toContain('Telnet');
  });

  it('rejects ini files without Protocol Name', () => {
    expect(parseSecureCRT([textFile('x.ini', '[Bookmarks]\nSubRep=\n')]).issues[0]!.message).toContain('Protocol Name');
    expect(parseSecureCRT([textFile('Default.ini', 'S:"Protocol Name"=SSH2\n')]).issues[0]!.message).toContain('未找到');
  });
});

describe('OpenSSH config', () => {
  const r = parseOpenSsh([loadFile('openssh/config')]);

  it('creates one connection per concrete alias', () => {
    expect(r.servers.map((s) => s.name)).toEqual(['web', 'db', 'db-alt', 'quoted host', 'bastion']);
    expect(byName(r, 'web')).toMatchObject({ host: '192.0.2.10', port: 22, user: 'deploy', auth: 'key', keyLabel: 'id_ed25519' });
    const db = byName(r, 'db');
    expect(db).toMatchObject({ host: '198.51.100.20', port: 2222, user: 'dbadmin', auth: 'key', keyLabel: 'db_ed25519' });
    expect(db.note).toContain('IdentityFile：~/.ssh/db_ed25519, ~/.ssh/db_rsa, ~/.ssh/id_ed25519');
    expect(db.note).toContain('ProxyJump：ops@bastion.example.com:22');
    expect(byName(r, 'quoted host').host).toBe('203.0.113.9');
  });

  it('applies first-match-wins including Host * defaults', () => {
    const bastion = byName(r, 'bastion');
    expect(bastion.user).toBe('fallback');
    expect(bastion.note).toContain('ProxyCommand');
  });

  it('warns about wildcards, Match and Include', () => {
    expect(r.warnings.some((w) => w.includes('*.example.com'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('Match'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('Include ~/.ssh/conf.d/*'))).toBe(true);
    expect(r.issues).toHaveLength(0);
  });

  it('handles negation and empty files', () => {
    const neg = parseOpenSsh([textFile('config', 'Host a b !b\n  Port 2200\nHost b\n  HostName 192.0.2.2\n')]);
    expect(byName(neg, 'a').port).toBe(2200);
    expect(byName(neg, 'b').port).toBe(22);
    expect(parseOpenSsh([textFile('config', '# nothing\n')]).issues[0]!.message).toContain('不是 ssh config');
    expect(parseOpenSsh([textFile('config', 'Host *\n  User x\n')]).issues[0]!.message).toContain('通配符');
  });
});

describe('EverShell export file', () => {
  const r = parseEverShell([loadFile('evershell/evershell-connections-sample.json')]);

  it('restores folders, settings, forwards and jump references', () => {
    const web = byName(r, 'web-01');
    expect(pathOf(r, web)).toBe('生产/华东');
    expect(web.forwards).toHaveLength(1);
    expect(web.advanced?.jumpServerId).toBe(byName(r, 'bastion').id);
    expect(byName(r, 'db-01')).toMatchObject({ auth: 'key', keyLabel: 'db_ed25519', advanced: { encoding: 'GBK' } });
    expect(byName(r, 'bastion').advanced).toMatchObject({ proxy: 'socks5', proxyHost: 'proxy.example.com', keepAliveSecs: 60 });
    expect(r.issues).toHaveLength(0);
  });

  it('leaves out a jump server that is not in the file, so overwriting keeps the existing one', () => {
    const doc = {
      format: 'evershell-connections',
      version: 1,
      folders: [],
      servers: [
        { id: 'a', name: 'a', host: '192.0.2.1', advanced: { jumpServerId: 'missing', encoding: 'GBK' } },
        { id: 'b', name: 'b', host: '192.0.2.2', advanced: { jumpServerId: null } },
      ],
    };
    const p = parseEverShell([textFile('x.json', JSON.stringify(doc))]);
    expect(byName(p, 'a').advanced).toMatchObject({ encoding: 'GBK' });
    expect(byName(p, 'a').advanced).not.toHaveProperty('jumpServerId');
    expect(byName(p, 'b').advanced?.jumpServerId).toBeNull();
  });

  it('reads remote desktop settings field by field and ignores anything else in them', () => {
    const doc = {
      format: 'evershell-connections',
      version: 1,
      folders: [],
      servers: [
        {
          id: 'r',
          name: 'win',
          host: 'win.example',
          proto: 'rdp',
          auth: 'key',
          keyLabel: 'id_rsa',
          user: 'admin',
          rdp: { domain: 'CORP\n', size: 'fixed', width: 99999, height: 900.4, clipboard: false, audio: 'off', cmdAsCtrl: false, gateway: 'gw', password: 'x' },
        },
        // 老版本导出的：没有 rdp 字段、没有端口
        { id: 'old', name: 'old-rdp', host: 'old.example', proto: 'rdp' },
        { id: 'bad', name: 'bad-rdp', host: 'bad.example', proto: 'rdp', port: 3390, rdp: 'fixed' },
        { id: 's', name: 'ssh', host: 'ssh.example' },
      ],
    };
    const p = parseEverShell([textFile('x.json', JSON.stringify(doc))]);
    expect(byName(p, 'win')).toMatchObject({
      proto: 'rdp',
      auth: 'password',
      port: 3389,
      user: 'admin',
      rdp: { domain: 'CORP', size: 'fixed', width: 8192, height: 900, clipboard: false, audio: 'off', cmdAsCtrl: false },
    });
    expect(Object.keys(byName(p, 'win').rdp!).sort()).toEqual(Object.keys(DEFAULT_RDP).sort());
    expect(byName(p, 'old-rdp')).toMatchObject({ port: 3389, rdp: DEFAULT_RDP });
    expect(byName(p, 'bad-rdp')).toMatchObject({ port: 3390, rdp: DEFAULT_RDP });
    expect(byName(p, 'ssh').port).toBe(22);
    expect(byName(p, 'ssh').rdp).toBeUndefined();
    expect(p.issues).toEqual([]);
  });

  it('rejects foreign json and flags newer versions', () => {
    expect(parseEverShell([textFile('x.json', '{"a":1}')]).issues[0]!.message).toContain('format');
    expect(parseEverShell([textFile('x.json', '{')]).issues[0]!.message).toContain('JSON');
    const newer = parseEverShell([textFile('x.json', JSON.stringify({ format: 'evershell-connections', version: 9, folders: [], servers: [{ name: 'a', host: '192.0.2.1' }] }))]);
    expect(newer.servers).toHaveLength(1);
    expect(newer.warnings[0]).toContain('v9');
  });
});
