import { DEFAULT_ADVANCED, DEFAULT_RDP_PORT, normalizeRdp, type AdvancedOptions, type ForwardRule } from '../hosts-store';
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportFile } from './export';
import { decodeText, extOf, fileName, parsePort } from './text';
import { linkFolders, ResultBuilder, type ImportFile, type ImportResult } from './types';

// 导回 EverShell 自己导出的 JSON。格式见 export.ts。

type Rec = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function pickAdvanced(raw: unknown): Partial<AdvancedOptions> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Rec;
  const out: Partial<AdvancedOptions> = {};
  if (r.proxy === 'none' || r.proxy === 'http' || r.proxy === 'socks5') out.proxy = r.proxy;
  if (typeof r.proxyHost === 'string') out.proxyHost = r.proxyHost;
  if (typeof r.proxyPort === 'number') out.proxyPort = r.proxyPort;
  if (typeof r.keepAliveSecs === 'number') out.keepAliveSecs = r.keepAliveSecs;
  if (typeof r.encoding === 'string') out.encoding = r.encoding;
  if (typeof r.termType === 'string') out.termType = r.termType;
  if (typeof r.legacyAlgorithms === 'boolean') out.legacyAlgorithms = r.legacyAlgorithms;
  return out;
}

function pickForwards(raw: unknown): ForwardRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ForwardRule[] = [];
  for (const r of raw as Rec[]) {
    if (!r || typeof r !== 'object') continue;
    if (r.type !== 'local' && r.type !== 'remote' && r.type !== 'dynamic') continue;
    out.push({
      id: str(r.id) ?? `fwd_${out.length}`,
      type: r.type,
      bindHost: str(r.bindHost) ?? '127.0.0.1',
      bindPort: parsePort(str(r.bindPort) ?? (typeof r.bindPort === 'number' ? r.bindPort : undefined)) ?? 0,
      targetHost: str(r.targetHost) ?? '',
      targetPort: parsePort(typeof r.targetPort === 'number' ? r.targetPort : str(r.targetPort)) ?? 0,
    });
  }
  return out;
}

export function parseEverShell(files: ImportFile[]): ImportResult {
  const b = new ResultBuilder('evershell');
  const jsons = files.filter((f) => extOf(f.path) === 'json');
  if (jsons.length === 0) {
    b.issue('', '未找到 .json 文件');
    return b.result;
  }

  for (const f of jsons) {
    const name = fileName(f.path);
    let doc: Partial<ExportFile>;
    try {
      doc = JSON.parse(decodeText(f.bytes)) as Partial<ExportFile>;
    } catch {
      b.issue(name, 'JSON 解析失败');
      continue;
    }
    if (!doc || doc.format !== EXPORT_FORMAT) {
      b.issue(name, '不是 EverShell 导出文件（缺少 format 标记）');
      continue;
    }
    if (typeof doc.version === 'number' && doc.version > EXPORT_VERSION) b.warn(`${name} 由更新版本的 EverShell 导出（格式 v${doc.version}），无法识别的字段将被忽略`);

    const folderRecs: { id: string; name: string; parentId: string | null }[] = [];
    for (const raw of Array.isArray(doc.folders) ? (doc.folders as unknown[]) : []) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Rec;
      if (typeof r.id === 'string' && typeof r.name === 'string') folderRecs.push({ id: r.id, name: r.name, parentId: str(r.parentId) ?? null });
    }
    const folderIds = linkFolders(b, folderRecs);

    // 跳板机引用的是导出文件里的服务器 id，导入后要换成新 id；先记下来源 id → 本地 id
    const serverIds = new Map<string, string>();
    const jumpRefs: { localId: string; sourceId: string }[] = [];

    for (const raw of Array.isArray(doc.servers) ? doc.servers : []) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Rec;
      const host = str(r.host)?.trim();
      if (!host) {
        b.issue(`${name} › ${str(r.name) ?? '?'}`, '缺少 host');
        continue;
      }
      const parentRaw = str(r.parentId);
      const parentId = parentRaw ? (folderIds.get(parentRaw) ?? null) : null;
      if (parentRaw && !parentId) b.warn(`${name}：部分连接的上级文件夹不在文件中，已放入根目录`);
      const advanced = pickAdvanced(r.advanced);
      const rdp = r.proto === 'rdp';
      const s = b.addServer({
        parentId,
        name: str(r.name)?.trim() || host,
        host,
        port: parsePort(typeof r.port === 'number' ? r.port : str(r.port)) ?? (rdp ? DEFAULT_RDP_PORT : 22),
        user: str(r.user) ?? '',
        note: str(r.note) ?? '',
        proto: rdp ? 'rdp' : 'ssh',
        // 远程桌面只用密码
        auth: !rdp && (r.auth === 'key' || r.auth === 'keychain') ? 'key' : 'password',
        keyLabel: str(r.keyLabel) ?? null,
        password: null,
        advanced: advanced ? { ...DEFAULT_ADVANCED, ...advanced, jumpServerId: null } : undefined,
        forwards: pickForwards(r.forwards),
        // 只认 7 个字段，逐项检查；SSH 连接上带着的也照收，导出再导入保持原样
        ...(rdp || (r.rdp && typeof r.rdp === 'object') ? { rdp: normalizeRdp(r.rdp) } : {}),
      });
      const sourceId = str(r.id);
      if (sourceId) serverIds.set(sourceId, s.id);
      const jump = advanced && (r.advanced as Rec).jumpServerId;
      if (typeof jump === 'string') jumpRefs.push({ localId: s.id, sourceId: jump });
    }

    for (const { localId, sourceId } of jumpRefs) {
      const target = serverIds.get(sourceId);
      const s = b.result.servers.find((x) => x.id === localId);
      if (!s?.advanced) continue;
      if (target) s.advanced.jumpServerId = target;
      // 跳板机不在这份文件里：不写这一项。新建的连接照常为「不使用」，覆盖现有连接时保留它原来的跳板机
      else delete s.advanced.jumpServerId;
    }
  }
  return b.result;
}
