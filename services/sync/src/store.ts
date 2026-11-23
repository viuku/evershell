// 同步服务的存储接口。app.ts 只认这里的接口，不知道背后是 D1 还是 node:sqlite，
// 两种部署方式因此能共用同一份路由代码（docs/specs/sync.md「同步服务」）。

export interface AccountRow {
  id: number;
  name: string;
  /** HMAC-SHA256(PEPPER, 登录凭据)，十六进制 */
  verifier: string;
  salt: string;
  /** KDF 参数的 JSON 文本 */
  kdf: string;
  wrappedKey: string;
}

export interface NewAccount {
  name: string;
  verifier: string;
  salt: string;
  kdf: string;
  wrappedKey: string;
  createdAt: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
}

export interface SessionRow {
  tokenHash: string;
  accountId: number;
  account: string;
  deviceId: string;
  lastSeenAt: number;
}

export interface DeviceRow extends DeviceInfo {
  lastSeenAt: number;
}

export interface PushRecord {
  collection: string;
  id: string;
  hlc: string;
  deleted: boolean;
  data: string;
}

export interface PulledRecord extends PushRecord {
  seq: number;
}

export type PushResult =
  | { ok: false; reason: 'quota_exceeded' }
  | { ok: true; seq: number; results: ({ status: 'ok' } | { status: 'stale'; hlc: string })[] };

export interface PullResult {
  records: PulledRecord[];
  seq: number;
  more: boolean;
}

export interface AdminDevice extends DeviceInfo {
  /** 这台设备最近一次登录的时间（同一台设备再登录会顶掉旧令牌） */
  loginAt: number;
  lastSeenAt: number;
}

export interface AdminAccount {
  id: number;
  name: string;
  createdAt: number;
  usedBytes: number;
  /** 含删除记录 */
  records: number;
  devices: AdminDevice[];
}

/** 备份用的原样行：列名就是表里的列名 */
export type DumpRow = Record<string, string | number | null>;

export interface RecordKey {
  accountId: number;
  collection: string;
  id: string;
}

export interface Store {
  findAccount(name: string): Promise<AccountRow | null>;
  /** 账号已存在时返回 null，不抛错 */
  createAccount(account: NewAccount): Promise<number | null>;
  /** 同一台设备再次登录时顶掉它的旧令牌，设备列表里一台设备只出现一次；顺带清掉这个账号的登录失败记录 */
  createSession(accountId: number, account: string, tokenHash: string, device: DeviceInfo, now: number): Promise<void>;
  findSession(tokenHash: string): Promise<SessionRow | null>;
  touchSession(tokenHash: string, now: number): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteDeviceSessions(accountId: number, deviceId: string): Promise<void>;
  renameDevice(accountId: number, deviceId: string, name: string): Promise<void>;
  listDevices(accountId: number): Promise<DeviceRow[]>;

  countLoginFailures(account: string, since: number): Promise<number>;
  /** 记一次失败，顺带删掉 before 之前的旧记录，表不会越积越大 */
  addLoginFailure(account: string, at: number, before: number): Promise<void>;

  /** 换登录凭据和包裹好的钥匙，并吊销除 keepTokenHash 以外的所有令牌，在一个事务里完成 */
  changePassword(
    accountId: number,
    secret: { verifier: string; salt: string; kdf: string; wrappedKey: string },
    keepTokenHash: string,
  ): Promise<void>;

  usage(accountId: number): Promise<{ bytes: number; records: number }>;
  /** records 里不会有重复的（集合, id），调用方已经查过 */
  pushRecords(accountId: number, records: PushRecord[], quotaBytes: number): Promise<PushResult>;
  pullRecords(accountId: number, since: number, limit: number, maxBytes: number): Promise<PullResult>;

  /** 一个事务里删掉这个账号的全部记录和全部会话，seq、used_bytes 归零（POST /v1/account/clear） */
  clearAccount(accountId: number): Promise<void>;

  // ---- 设置（docs/specs/sync-admin.md「存储」） ----

  /** settings 表的全部键值；还没跑 0002 迁移、没有这张表时返回空的，不报错 */
  getSettings(): Promise<Record<string, string>>;
  /** 一个事务里写入（有就覆盖）；没有 settings 表时返回 false */
  saveSettings(values: Record<string, string>): Promise<boolean>;

  // ---- 管理后台 ----

  /** 数据库文件的字节数；拿不到给 null */
  dbBytes(): Promise<number | null>;
  /** 全部账号和它们的设备，账号按注册先后、设备按最后在线倒序 */
  adminAccounts(): Promise<AdminAccount[]>;
  /** 一个事务里删掉账号的记录、会话、登录失败记录和账号本身；账号不存在也不报错 */
  deleteAccount(accountId: number): Promise<void>;
  clearLoginFailures(account: string): Promise<void>;

  /** 备份用：accounts、sessions 两张表的全部行（一个事务里读）和 settings 的全部行 */
  exportTables(): Promise<{ accounts: DumpRow[]; sessions: DumpRow[]; settings: DumpRow[] }>;
  /** 备份用：按主键顺序读 records 的一页，after 是上一页最后一行的主键 */
  exportRecords(after: RecordKey | null, limit: number): Promise<DumpRow[]>;
}
