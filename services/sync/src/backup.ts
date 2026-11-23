// 管理后台的「下载备份」：把 accounts、sessions、records、settings 四张表写成 SQL 文本
// （docs/specs/sync-admin.md「备份」）。失败限流的记录 auth_failures 不备份。
//
// records 按主键分页读，每页 200 行，一次最多 40 页：D1 免费版每个请求最多 50 次查询。
// 再大就请用命令行导出（docs/handbook/sync-service.md「备份和恢复」）。

import { CONTROL, enc, SERVICE_VERSION, toHex } from './common.ts';
import type { DumpRow, RecordKey, Store } from './store.ts';

/** 表结构版本：最新那个迁移文件的编号，改表结构时跟着改（测试会核对） */
export const SCHEMA_VERSION = '0003';

export const BACKUP_PAGE = 200;
export const BACKUP_MAX_PAGES = 40;
// 整个备份要在内存里拼成一段文本再回给浏览器，Workers 每个请求只有 128 MB 内存，
// 记录数据超过这么多就不在网页里生成
export const BACKUP_MAX_BYTES = 16 * 1024 * 1024;

export type BackupResult = { ok: true; text: string } | { ok: false };

export async function buildBackup(
  store: Store,
  opts: { now: number; maxPages?: number; maxBytes?: number },
): Promise<BackupResult> {
  const maxPages = opts.maxPages ?? BACKUP_MAX_PAGES;
  const maxBytes = opts.maxBytes ?? BACKUP_MAX_BYTES;

  // 先读账号，再读记录：读记录的过程中新建的账号，它的记录跳过；
  // 期间新推上来的记录让账号的 seq 对不上，文件末尾按导入的记录校正
  const { accounts, sessions, settings } = await store.exportTables();
  const known = new Set(accounts.map((a) => Number(a.id)));

  const lines: string[] = header(opts.now);
  lines.push('', '-- accounts');
  for (const row of accounts) lines.push(insert('accounts', row));
  lines.push('', '-- sessions');
  for (const row of sessions) if (known.has(Number(row.account_id))) lines.push(insert('sessions', row));
  lines.push('', '-- settings');
  for (const row of settings) lines.push(insert('settings', row));

  lines.push('', '-- records');
  let after: RecordKey | null = null;
  let bytes = 0;
  for (let page = 0; ; page++) {
    if (page === maxPages) return { ok: false };
    // 多取一行，用来判断后面还有没有，不用多查一次
    const rows = await store.exportRecords(after, BACKUP_PAGE + 1);
    const more = rows.length > BACKUP_PAGE;
    if (more) rows.length = BACKUP_PAGE;
    for (const row of rows) {
      if (!known.has(Number(row.account_id))) continue;
      bytes += String(row.data).length;
      if (bytes > maxBytes) return { ok: false };
      lines.push(insert('records', row));
    }
    if (!more) break;
    const last = rows[rows.length - 1];
    after = { accountId: Number(last.account_id), collection: String(last.collection), id: String(last.id) };
  }

  lines.push(
    '',
    '-- 按导入的记录校正每个账号的序号和已用空间（生成备份期间可能有新的推送）',
    'UPDATE accounts SET',
    '  used_bytes = (SELECT COALESCE(SUM(size), 0) FROM records WHERE records.account_id = accounts.id),',
    '  seq = MAX(seq, (SELECT COALESCE(MAX(seq), 0) FROM records WHERE records.account_id = accounts.id));',
    '',
  );
  return { ok: true, text: lines.join('\n') };
}

function header(now: number): string[] {
  const at = new Date(now).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  return [
    '-- EverShell 同步服务备份',
    `-- 生成时间：${at}`,
    `-- 服务版本：evershell-sync ${SERVICE_VERSION}`,
    `-- 表结构版本：${SCHEMA_VERSION}（services/sync/migrations/${SCHEMA_VERSION}_*.sql）`,
    '-- 内容：accounts、sessions、records、settings 四张表的全部行。同步数据保持加密状态，邀请码也是密文。',
    '-- 恢复：只能恢复到同一个部署（PEPPER 未更换）。先清空上面四张表，再执行本文件：',
    '--   Cloudflare：npx wrangler d1 execute evershell-sync --remote --file=<本文件>',
    '--   自建：先停止服务，再 sqlite3 /data/sync.db < <本文件>',
    '-- 详细步骤见 docs/handbook/sync-service.md「备份和恢复」。',
  ];
}

function insert(table: string, row: DumpRow): string {
  const cols = Object.keys(row);
  return `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => sqlValue(row[c])).join(', ')});`;
}

function sqlValue(v: DumpRow[string]): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('备份遇到无法表示的数值');
    return String(v);
  }
  // 存进库里的文本都校验过、不含控制字符；万一有，用十六进制写，免得换行之类的东西弄乱 SQL 文本
  if (CONTROL.test(v)) return `CAST(X'${toHex(enc.encode(v))}' AS TEXT)`;
  return `'${v.replace(/'/g, "''")}'`;
}
