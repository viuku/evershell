// 管理后台的「恢复备份」：把备份文件的行解析成数据（docs/specs/sync-admin.md「恢复备份」）。
//
// 上传的文件是不可信输入，绝不当 SQL 执行：只认 backup.ts 写出来的那几种行，表名列名要和常量逐字一样，
// 解析出来的值由 store-sql.ts 用绑定参数写库。多一个空格也不认，宁可拒绝也不猜。

import { BACKUP_TAIL, insertPrefix } from './backup.ts';
import { CONTROL } from './common.ts';
import type { DumpTable, RestoreRows } from './store.ts';
import { ADMIN_VERIFIER_KEY, DUMP_COLUMNS, DUMP_TABLES } from './store-sql.ts';

export const RESTORE_MAX_LINES = 1000;
export const RESTORE_MAX_RECORDS = 50_000;

const TABLES = DUMP_TABLES.map((table) => ({
  table,
  prefix: insertPrefix(table),
  types: Object.values(DUMP_COLUMNS[table]),
}));

/** index 是第一个认不出的行在 lines 里的位置（从 0 起） */
export type ParsedLines = { ok: true; rows: RestoreRows } | { ok: false; index: number };

export function parseBackupLines(lines: string[]): ParsedLines {
  const rows: RestoreRows = { accounts: [], sessions: [], records: [], settings: [] };
  for (const [index, line] of lines.entries()) {
    // 末尾校正序号的那一句跳过，恢复时服务器自己校正
    if (line === '' || line.startsWith('--') || BACKUP_TAIL.includes(line)) continue;
    const parsed = parseInsert(line);
    if (!parsed) return { ok: false, index };
    // 现在的备份里没有这一行；万一有也不认，恢复备份不能换掉管理密码
    if (parsed.table === 'settings' && parsed.values[0] === ADMIN_VERIFIER_KEY) continue;
    rows[parsed.table].push(parsed.values);
  }
  return { ok: true, rows };
}

function parseInsert(line: string): { table: DumpTable; values: (string | number)[] } | null {
  const found = TABLES.find((t) => line.startsWith(t.prefix));
  if (!found) return null;
  const { table, prefix, types } = found;
  const values: (string | number)[] = [];
  let pos = prefix.length;
  for (const [i, type] of types.entries()) {
    const item = parseValue(line, pos);
    // 四张表的列都不允许 NULL、整数列都是整数，类型不符的写进正式表以后会让服务出错
    if (!item || typeof item.value !== (type === 'int' ? 'number' : 'string')) return null;
    values.push(item.value as string | number);
    const separator = i === types.length - 1 ? ');' : ', ';
    if (!line.startsWith(separator, item.end)) return null;
    pos = item.end + separator.length;
  }
  return pos === line.length ? { table, values } : null;
}

// 带 y 标志：只在 lastIndex 那个位置匹配
const NULL = /NULL/y;
const NUMBER = /-?\d{1,16}/y;
const STRING = /'([^']*(?:''[^']*)*)'/y;
const HEX_TEXT = /CAST\(X'([0-9a-fA-F]*)' AS TEXT\)/y;

function parseValue(line: string, pos: number): { value: string | number | null; end: number } | null {
  const match = (re: RegExp) => {
    re.lastIndex = pos;
    return re.exec(line);
  };
  let m = match(STRING);
  if (m) {
    // 含控制字符的文本 backup.ts 一律写成十六进制，直接出现的不是它写的
    if (CONTROL.test(m[1])) return null;
    return { value: m[1].replaceAll("''", "'"), end: pos + m[0].length };
  }
  m = match(NUMBER);
  if (m) {
    const value = Number(m[0]);
    return Number.isSafeInteger(value) ? { value, end: pos + m[0].length } : null;
  }
  m = match(HEX_TEXT);
  if (m) {
    const value = hexText(m[1]);
    return value === null ? null : { value, end: pos + m[0].length };
  }
  m = match(NULL);
  return m ? { value: null, end: pos + m[0].length } : null;
}

function hexText(hex: string): string | null {
  if (hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
