import type { BackupOpenResult, BackupPlatform } from '../types';
import type { MockVault } from './mock-sync';

// ?mock 预览用的完整备份：能走完导出、导入整个流程，但文件没有加密（文件里写明了）。
// 口令只存一个摘要，用来模拟「口令不正确」。报错文字和真实现一致（crates/vault/src/backup.rs、apps/desktop/src-tauri/src/backup.rs）。

const FORMAT = 'evershell-backup';
const SECRET_TARGET = /^[A-Za-z0-9_-]{1,64}\.(password|privateKey|passphrase)$/;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function digest(passphrase: string, createdAt: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${createdAt}\0${passphrase}`));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface MockFile {
  format: string;
  version: number;
  createdAt: string;
  app: string;
  preview: string;
  check: string;
  data: unknown;
  secrets: Record<string, string>;
}

export function createMockBackupPlatform(vault: MockVault, opts: { delayMs?: number } = {}): BackupPlatform {
  const wait = opts.delayMs ?? 500;
  let staged: Map<string, string> | null = null;
  return {
    async seal(passphrase, createdAt, app, data, secretIds) {
      if ([...passphrase].length < 12) throw new Error('口令至少需要 12 个字符');
      await delay(wait);
      const secrets: Record<string, string> = {};
      for (const id of secretIds) {
        if (!SECRET_TARGET.test(id)) throw new Error('备份中含有无效的条目编号');
        const v = await vault.get(id);
        if (v !== null) secrets[id] = v;
      }
      const file: MockFile = {
        format: FORMAT,
        version: 1,
        createdAt,
        app,
        preview: '网页预览生成的备份，没有加密，只能在预览中导入',
        check: await digest(passphrase, createdAt),
        data: JSON.parse(data) as unknown,
        secrets,
      };
      return JSON.stringify(file, null, 2);
    },

    async open(passphrase, text): Promise<BackupOpenResult> {
      staged = null;
      await delay(wait);
      let file: Partial<MockFile>;
      try {
        file = JSON.parse(text) as Partial<MockFile>;
      } catch {
        throw new Error('无法识别该备份文件：不是 JSON');
      }
      if (file?.format !== FORMAT) throw new Error('无法识别该备份文件：不是 EverShell 备份');
      if (typeof file.version !== 'number' || file.version > 1) throw new Error('该备份由更新版本的 EverShell 创建，请升级后再导入');
      if (typeof file.createdAt !== 'string' || typeof file.check !== 'string') throw new Error('无法识别该备份文件：缺少字段');
      if ((await digest(passphrase, file.createdAt)) !== file.check) throw new Error('口令不正确，或文件已损坏');
      const secrets = Object.entries(file.secrets ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string');
      if (secrets.some(([id]) => !SECRET_TARGET.test(id))) throw new Error('无法识别该备份文件：备份中含有无效的条目编号');
      staged = new Map(secrets);
      return { createdAt: file.createdAt, app: typeof file.app === 'string' ? file.app : 'EverShell', data: JSON.stringify(file.data ?? {}), secretIds: [...staged.keys()] };
    },

    async existingSecrets(ids) {
      const have = new Set(vault.ids());
      return ids.filter((id) => have.has(id));
    },

    async applySecrets(writes) {
      const from = staged;
      staged = null;
      if (!from) throw new Error('备份内容已失效，请重新选择文件');
      for (const w of writes) {
        if (!SECRET_TARGET.test(w.to) || !from.has(w.from)) throw new Error('备份中含有无效的条目编号');
      }
      await delay(100);
      for (const w of writes) await vault.set(w.to, from.get(w.from)!);
    },

    async discard() {
      staged = null;
    },
  };
}
