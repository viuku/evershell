import type { HostKeyInfo, HostKeyProblem, KnownHostEntry, SecretStore } from '../types';
import { readTextStrict, writeText } from './storage';

// 服务器指纹记录。内容就是 OpenSSH 的 known_hosts 格式，可以把 ~/.ssh/known_hosts 原样导进来。
// 校验在 Rust 内核里做（crates/ssh-core/src/known_hosts.rs），这里只负责存取和增删行。
//
// 桌面端存进加密的保险箱：防止别的程序悄悄改记录、把冒充的服务器写成“认识的”。
// 网页端没有保险箱，存在浏览器里。

/** 保险箱里的条目名 */
const SECRET_ID = 'known_hosts';
/** 网页端存在 localStorage 的键 */
const LOCAL_KEY = 'evershell.knownHosts';

/** known_hosts 里查这台服务器用的名字，和 Rust 的 host_name 一致 */
export function hostName(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/** 新记一把钥匙时加的那一行 */
export function lineFor(host: string, port: number, key: HostKeyInfo): string {
  return `${hostName(host, port)} ${key.openssh}`;
}

// ---------- 远程桌面证书 ----------
// 和 SSH 的主机密钥记在同一份 known_hosts 里，用自己的一种行（docs/specs/remote-desktop.md「证书」）：
//   [主机]:端口 x-rdp-cert-sha256 <指纹的 base64> <证书到期日>
// SSH 的校验和 OpenSSH 都会跳过这种不认识的类型。校验在 Rust（crates/rdp-core 的 known::check）。

/** 远程桌面证书行的类型名 */
export const RDP_CERT_TYPE = 'x-rdp-cert-sha256';

/** 只把 ASCII 字母转小写（Rust 那边要用 to_ascii_lowercase 对应）：非 ASCII 字符各语言的小写规则不一定一样，原样留着两边才对得上 */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** 证书行开头的主机写法：不管端口是多少都写 [host]:port，主机名小写 */
function rdpHostField(host: string, port: number): string {
  return `[${asciiLower(host)}]:${port}`;
}

/**
 * 新记一张远程桌面证书时加的那一行，和 Rust 的 known::line 一字不差。
 * fingerprint 是 `SHA256:` 加无填充的 base64（同 SSH 指纹的写法），行里只写 base64；没有到期日时省掉最后一段
 */
export function rdpCertLine(host: string, port: number, fingerprint: string, notAfter: string | null): string {
  const b64 = fingerprint.startsWith('SHA256:') ? fingerprint.slice('SHA256:'.length) : fingerprint;
  const line = `${rdpHostField(host, port)} ${RDP_CERT_TYPE} ${b64}`;
  return notAfter ? `${line} ${notAfter}` : line;
}

/** 删掉这台主机这个端口旧的远程桌面证书行，再追加 line；SSH 的行、注释、别的主机和端口原样不动 */
export function setRdpCert(knownHosts: string, host: string, port: number, line: string): string {
  const target = rdpHostField(host, port);
  const kept = knownHosts.split('\n').filter((l) => {
    const [name, type] = l.trim().split(/\s+/);
    return !(type === RDP_CERT_TYPE && name !== undefined && asciiLower(name) === target);
  });
  return appendLine(kept.join('\n'), line);
}

/** 主机密钥没通过时用户的决定：trust 接受并保存、once 只接受本次、update 核实后换成新密钥、cancel 不连 */
export type HostKeyDecision = 'trust' | 'once' | 'update' | 'cancel';
/** 要问用户的情况；被吊销的密钥直接拒绝，不问 */
export type AskableHostKeyProblem = Extract<HostKeyProblem, { kind: 'unknown' | 'changed' }>;

/** 按用户的决定处理：记下或换掉密钥后重连，或者只放行这一次（`trustOnce` 是临时加进记录的一行，不保存）。
 *  `retry` 为 false 表示不连了 */
export async function applyHostKeyDecision(
  store: KnownHostsStore,
  problem: HostKeyProblem,
  decision: HostKeyDecision,
): Promise<{ retry: true; trustOnce: string } | { retry: false }> {
  if (problem.kind === 'unknown' && decision === 'trust') {
    await store.trust(problem.host, problem.port, problem.key);
    return { retry: true, trustOnce: '' };
  }
  if (problem.kind === 'unknown' && decision === 'once') {
    return { retry: true, trustOnce: lineFor(problem.host, problem.port, problem.key) };
  }
  if (problem.kind === 'changed' && decision === 'update') {
    await store.replace(problem);
    return { retry: true, trustOnce: '' };
  }
  return { retry: false };
}

/** 连接时交给后端的记录：保存的记录，加上“只接受本次”临时放行的那一行 */
export function withTrustOnce(knownHosts: string, trustOnce: string): string {
  return trustOnce ? `${knownHosts}\n${trustOnce}\n` : knownHosts;
}

/** 读改写的队列按保险箱算：会话、编辑连接、云同步各建了一个 KnownHostsStore，共用同一个队列才不会互相覆盖 */
const chains = new WeakMap<SecretStore, Promise<unknown>>();
/** 写的时候发现被别的窗口抢先改过，最多重做几次 */
const MAX_ATTEMPTS = 10;

export class KnownHostsStore {
  constructor(private readonly secrets: SecretStore) {}

  /**
   * 连接校验用。读不出来（比如钥匙串拒绝访问）时当作空记录：每台服务器都会再问一次，但不会放过对不上的指纹。
   * 要改了再写回的不能用它，见 loadStrict
   */
  async load(): Promise<string> {
    try {
      return await this.loadStrict();
    } catch (err) {
      console.error('[known-hosts] 读取指纹记录失败', err);
      return '';
    }
  }

  /** 第一次连接时用户点了信任 */
  trust(host: string, port: number, key: HostKeyInfo): Promise<void> {
    return this.modify((text) => appendLine(text, lineFor(host, port, key)));
  }

  /** 指纹变了、用户核实后点了更新：删掉只属于这台服务器的旧行，记下新的。
   *  带通配的旧行不删（会影响别的服务器），新行在前面匹配上就算认识，不受它影响 */
  replace(problem: Extract<HostKeyProblem, { kind: 'changed' }>): Promise<void> {
    const stale = new Set(problem.recorded.filter((r) => r.exact).map((r) => r.line));
    return this.modify((text) =>
      appendLine(
        text
          .split('\n')
          .filter((l) => !stale.has(l))
          .join('\n'),
        lineFor(problem.host, problem.port, problem.key),
      ),
    );
  }

  /** 远程桌面证书「接受并保存」「已核实，更新证书」：换掉这台主机这个端口的旧证书行（line 由 rdpCertLine 生成） */
  saveRdpCert(host: string, port: number, line: string): Promise<void> {
    return this.modify((text) => setRdpCert(text, host, port, line));
  }

  /**
   * 云同步用：全部非空行，原样（只去掉行尾的 \r）。读不出来时抛错，不当成空的：
   * 当成空的话，同步会以为指纹全删了、把删除发到别的设备上。抛错时这一轮同步失败，稍后重试
   */
  async lines(): Promise<string[]> {
    return splitLines(await this.loadStrict());
  }

  /** 云同步用：整份改写所有行；和 trust / replace 排同一个队，不会互相覆盖 */
  editLines(edit: (lines: string[]) => string[]): Promise<void> {
    return this.modify((text) => {
      const lines = edit(splitLines(text));
      return lines.length ? `${lines.join('\n')}\n` : '';
    });
  }

  /** 读不出来就抛错 */
  private async loadStrict(): Promise<string> {
    if (!this.secrets.available) return readTextStrict(LOCAL_KEY) ?? '';
    return (await this.secrets.get(SECRET_ID)) ?? '';
  }

  // 两个标签同时确认指纹时，读改写要排队，免得后写的覆盖先写的。
  // 读失败时整个修改作废并报错：拿空内容加一行写回，会把以前记下的指纹全部覆盖掉
  private modify(edit: (text: string) => string): Promise<void> {
    const prev = chains.get(this.secrets) ?? Promise.resolve();
    const next = prev.then(() => this.commit(edit));
    chains.set(this.secrets, next.catch(() => {}));
    return next;
  }

  /**
   * 读、改、写。上面的队列只管一个窗口，连接管理器窗口有它自己的：保险箱能「比较后写入」时，
   * 写之前那条已经被别的窗口改过就按新内容重做，不把别人刚写的盖掉（不然同步会把丢掉的行当成删除发出去）。
   * 这条路上读不出来直接报错、不写
   */
  private async commit(edit: (text: string) => string): Promise<void> {
    const { secrets } = this;
    if (!secrets.available || !secrets.setIf) {
      let text: string;
      try {
        text = await this.loadStrict();
      } catch (err) {
        throw new Error(`无法读取已有的主机密钥记录，为避免将其覆盖，本次未写入（${errorText(err)}）`);
      }
      return this.save(edit(text));
    }
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const raw = await secrets.get(SECRET_ID);
      if (await secrets.setIf(SECRET_ID, raw, edit(raw ?? ''))) return;
    }
    throw new Error('无法保存服务器指纹：其他窗口正在修改，请稍后重试');
  }

  private async save(text: string): Promise<void> {
    if (this.secrets.available) await this.secrets.set(SECRET_ID, text);
    // 写失败由这里报错给调用方，不再另外弹“无法保存设置”
    else if (!writeText(LOCAL_KEY, text, { report: false })) throw new Error('本机存储空间不足或不可用');
  }
}

/** 记录里出现过的密钥类型（算法名），去重、照原顺序 */
export function hostKeyTypes(entries: readonly KnownHostEntry[]): string[] {
  return [...new Set(entries.map((e) => e.key.algorithm))];
}

/** 记录里的指纹，去重、照原顺序（同一把钥匙可能记了好几行） */
export function uniqueFingerprints(entries: readonly KnownHostEntry[]): string[] {
  return [...new Set(entries.map((e) => e.key.fingerprint))];
}

function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  return String(err);
}

function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '');
}

function appendLine(text: string, line: string): string {
  const body = text.replace(/\n+$/, '');
  return body ? `${body}\n${line}\n` : `${line}\n`;
}
