# 机密不经过前端：连接只传条目编号，后端自己取

> 2026-12-10 起草，所有者 2026-12-16 按推荐批准，排在开放给别人用之前做，还没施工。对应 [security.md](../handbook/security.md#已知缺口2026-10-18) 的缺口「机密在前端经过」。所有者拍板的两点在最后一节。

## 问题

保险箱把密码、私钥、口令加密存在磁盘上，但每次连接都要把它们解出来、交给界面那一层、再由界面放进连接参数送回 Rust。界面层是 JS：字符串改不了、清不掉，什么时候被回收由引擎决定。结果是：

- 存好的机密每连一次（包括重连、复制会话、AI 开标签、测试连接）就在 JS 里多一份，并且一直被会话对象引用到标签关闭。
- 桌面端有一个“按编号读出任意机密”的命令，所有窗口都能调。
- 分册和 [sync.md](sync.md#加密和钥匙) 里“机密原文不离开 Rust”这句话，只对同步那条路成立，对连接这条路不成立。

## 现状（2026-12-10 按代码查的）

代码位置写的是文件和函数名，不写行号。

### 机密存在哪

| 平台 | 存在哪 | 代码 |
|---|---|---|
| 桌面端 | 保险箱 `vault.json`，每条单独加密；钥匙在系统钥匙串。Rust 进程里缓存的是钥匙和密文，读一条解一条 | `apps/desktop/src-tauri/src/secrets.rs` 的 `Secrets`，`crates/vault` |
| 网页版 | **没有保险箱**，什么都不保存：`available` 为 false，每次连接都要输入密码或选私钥 | `apps/web/src/wasm-backend.ts` 的 `noSecrets` |
| `?mock` | 假保险箱，明文放在浏览器本地存储 `evershell.mock-secrets`，只用于预览 | `packages/ui/src/mock/mock-backend.ts` 的 `MockSecrets` |

保险箱里的条目：`<服务器 id>.password`、`<私钥 id>.privateKey`、`<私钥 id>.passphrase`（还没搬进私钥库的旧数据是 `<服务器 id>.privateKey` / `.passphrase`）、`known_hosts`、`sync.session`，以及只有 Rust 写的保险箱编号（清单见 [data.md](../handbook/data.md)）。

### 存好的机密怎么到服务器（桌面端）

1. 界面调 `resolveAuth`（`packages/ui/src/core/connect.ts`）：`secrets.get(<id>.password)`，或 `KeyLibrary.load`（`core/key-library.ts`）读私钥和口令。每个 `get` 是一次 Tauri 命令 `secret_get`（`apps/desktop/src-tauri/src/commands.rs`），Rust 解密后把原文作为返回值经 IPC 送进 JS。
2. 原文放进 `AuthConfig`（`packages/ui/src/types.ts`，字段 `password`、`privateKey`、`passphrase` 都是字符串），再放进会话的 `entry.options.auth`（`core/session-manager.ts`），**一直留到标签关闭**，重连时还会沿用（`authForReconnect`）。
3. `SessionManager.connect` 把它放进 `ConnectOptions`，`apps/desktop/src/tauri-backend.ts` 用 `invoke('ssh_connect', { opts })` 再经 IPC 送回 Rust。
4. Rust 的 `ssh_connect` 把 `AuthOpts` 移进 `ssh_core::Auth`（`crates/ssh-core/src/lib.rs`，丢弃时清零，没有 `Debug`），交给 `Connection::connect`。

调 `resolveAuth` 的地方：`packages/ui/src/App.tsx` 的 `connectServer`、`reconnect`、`duplicateSession`，以及交给「AI 接入」的 `authFor`。连接编辑框的「测试连接」另有一份同样的逻辑（`components/manager/EditConnectionDialog.tsx` 的 `buildAuth`、`withSavedPassword`）。

### 明文出现在哪些地方

| 位置 | 哪些机密 | 能不能清 |
|---|---|---|
| JS 堆：`secret_get` 的返回值、`AuthConfig`、会话的 `entry.options.auth` | 存好的密码、私钥、口令；用户输入的密码 | 清不掉；被会话引用到标签关闭 |
| JS 堆：弹框和表单的输入状态（`components/common/Dialogs.tsx` 的密码框、私钥框、二次验证框；`EditConnectionDialog.tsx` 的表单；`components/sync/SyncDialog.tsx`、`CloudDataDialog.tsx` 的同步密码；`components/manager/KeyLibraryDialog.tsx`） | 用户当场输入的 | 清不掉；弹框关掉后不再引用 |
| IPC 消息（JSON）：`secret_get` 的返回、`ssh_connect` 的参数、`secret_set`、`secret_set_if`、`key_inspect`、`ssh_auth_answer`、`sync_derive`、`local_pick_key_file` 的返回 | 全部种类 | Tauri 的 IPC 缓冲不在控制之内 |
| Rust 内存 | 全部 | `Auth`、`KbdAnswers`、同步密码都在丢弃时清零；交给 russh 编码发送的那一份清不了（[keyboard-interactive.md](keyboard-interactive.md#安全) 已写） |
| WASM 内存（网页版） | 用户输入的 | Rust 那份会清零，但 WASM 内存和页面里的 JS 同处一个环境，JS 读得到 |
| 浏览器本地存储 | 只有 `?mock` 的假保险箱 | 预览用，不算 |

日志：没有发现机密进日志的地方。Rust 端带机密的类型（`Auth`、`AuthOpts`、`ConnectOpts`、`KbdAnswers`）都没有 `Debug`；`session.rs` 的日志只有主机和端口。前端的 `console` 输出只有错误对象（`grep -rnE "console\.(log|error|warn)" packages/ui/src apps/desktop/src apps/web/src` 现查），没有打印连接参数的。风险在以后：只要原文还在 JS 里，哪天有人打印一次连接参数就进了日志。

### 其他路径

- **私钥库**（[key-library.md](key-library.md)）：`KeyLibrary.add` 从界面拿到私钥原文，先 `inspectPrivateKey`（`key_inspect`，原文再过一次 IPC），再 `secrets.set`；`load` 读回 JS 给连接用；`migrateServerKeys` 把旧条目读进 JS、写到新编号、再读回来核对。桌面端选私钥文件由 Rust 读（`local_pick_key_file`），但内容作为返回值交给了 JS。
- **二次验证**（[keyboard-interactive.md](keyboard-interactive.md)）：回答在弹框里输入，`ssh_auth_answer` 送给 Rust，Rust 立刻包成 `KbdAnswers`。前端不保存，弹框关掉后不再引用。像密码的提示用连接带的密码自动回答，这一步在内核里。
- **云同步**（[sync.md](sync.md)）：机密的上传下载走 `sealSecret` / `openSecret` / `moveSecret`，原文不出 Rust（`secrets.rs` 的 `seal_entry`、`open_entry`，并且 `check_sync_entry` 不让把机密当普通记录封出去）。同步密码在界面里输入，经 `sync_derive` 交给 Rust，前端的 `core/sync/account.ts` 用完不保存。登录令牌 `sync.session` 是前端读出来放进请求头的（`core/sync/engine.ts`），因为同步的网络请求在前端发。
- **AI 接入**（[ai-channel.md](ai-channel.md)）：转接进程（`apps/desktop/src-tauri/src/mcp.rs`）和本机套接字（`ai_channel.rs`）不碰保险箱，通道里没有返回机密的操作。AI 要开标签时，主窗口照手动连接那样调 `resolveAuth`，所以机密同样经过 JS。
- **导入**：只有 FinalShell 的配置带密码。`core/importers/finalshell.ts` 在 JS 里解出密码（一键导入时文件由 Rust 读出、整份交给前端），`components/manager/ImportDialog.tsx` 的 `runImport` 逐条 `secrets.set`。只写不读。
- **导出**：`evershell-connections` 不带密码、不带私钥，也不带 `keyId`（`core/importers/export.ts`）。没有机密经过。
- **回收站清理**：`core/hosts-store.ts` 的 `purgeExpiredTrash` 为了知道“有没有这条”把原文读进 JS 再删。
- **主机密钥记录**：存在保险箱条目 `known_hosts`，前端读出、连接时整段传给内核（`core/known-hosts.ts`）。它不是登录机密，放保险箱是为了防篡改。
- **跳板机、代理**：连接清单里有字段（`jumpServerId` 等），只保存、不生效，现在没有机密经过。

### 一个要说清的事实

桌面端所有窗口（主窗口、连接管理器、编辑器、AI 接入）都能调全部自定义命令：`apps/desktop/src-tauri/build.rs` 没有给命令划分窗口，`capabilities/` 管的只是 Tauri 自带的那些权限（这是按 Tauri 2 的默认行为读配置得出的，没有在运行中的应用里试过）。所以 `secret_get` 现在是“任何一个窗口里的脚本都能把保险箱读空”。

## 目标与边界

### 做得到的

**桌面端，存好的密码、私钥、口令：前端从不经手。** 界面只传条目编号（如 `srv_ab12.password`、`key_cd34.privateKey`），Rust 在连接时自己从保险箱取。读原文的命令去掉；前端拿不到“按编号读出登录机密”的办法。

**从文件选的私钥（桌面端）：前端从不经手。** Rust 读文件后留在自己手里，只把文件名和一个临时编号交给界面。

### 做不到的，以及怎么缩短

用户当场输入的东西必须在网页里输入：连接时输入的密码、粘贴的私钥、私钥口令、二次验证的回答、同步密码、导入文件里带的密码。这些至少在 JS 里出现一次，JS 字符串清不掉。能做的是**只经手一次、马上交走、之后只留编号**：

| 输入 | 现在留多久 | 改成 |
|---|---|---|
| 连接时输入的密码（不记住） | 留在会话对象里，到标签关闭 | 弹框提交时交给后端暂存，会话只留临时编号 |
| 连接时输入的密码（记住） | 同上，另存一份进保险箱 | 提交时直接写进保险箱，会话只留条目编号 |
| 粘贴的私钥、输入的口令 | 留在会话对象里；导入私钥库时过三次 IPC | 提交时交给后端暂存；之后认私钥、存进私钥库都用编号 |
| 二次验证的回答 | 提交后不再引用 | 不变（已经是最短） |
| 同步密码 | 提交后不再引用 | 不变；补一条界面测试，确认提交后输入状态清空 |
| FinalShell 导入的密码 | 导入过程中 | 不变：来源文件本身就等于明文（FinalShell 的加密是固定钥匙） |

“交走以后”JS 里那份字符串还在堆里，只是没有东西引用它，等引擎回收。这是浏览器内核的限制，绕不开。

### 网页版能得到什么

网页版没有保险箱，没有“存好的机密”，所以“后端自己取”在网页版没有对象。它得到的只有两样：

- 和桌面端同一套接口、同一条界面逻辑（守则 1），以后网页版有了保险箱（M3 之后，方案另定）可以直接接上。
- 输入的密码、私钥不再被会话对象长期引用，改存在 WASM 内存里，用完清零。

**得不到的**：WASM 和页面里的 JS 在同一个环境里，页面里的脚本读得到 WASM 内存，也能截住输入框。网页版不存在“前端拿不到”这回事，这次改动不改变网页版的防护水平，不要对外这样说。`?mock` 同理，它的假保险箱本来就是明文。

### 这次改动防的是什么，不防什么

防的是**被动暴露**：机密不再躺在 JS 堆里、不再随每次连接在 IPC 消息里来回、不会因为以后哪行代码打印了连接参数而进日志；窗口里的脚本不能再一条命令把保险箱读空；私钥原文和口令没有任何办法从前端读出。

不防**窗口里已经有恶意脚本在主动操作**（脚本注入，或者前端依赖被投毒）。它仍然能：

1. 截住用户正在输入的东西。
2. 让后端拿着某条保存的密码去连它指定的服务器，对方就收到了密码。私钥没有这个问题：公钥认证不会把私钥发给服务器，下面的方案也不允许把私钥条目当密码用。要堵住得把密码和服务器地址绑在一起，见最后一节的拍板点。
3. 走云同步的那组命令：用它自己定的同步密码派生钥匙，让后端把保险箱钥匙锁一份交出来（`sync_derive` + `sync_wrap_key`，这是注册云同步的正常流程），再让后端把任意机密封成同步密文（`sync_seal_secret`），离线解开。这条路这次不动，记进已知缺口。
4. 往已经连上的终端里输入命令。

也就是说，改完以后“窗口里的脚本”仍然是受信任的一方，只是它平时不再手握机密。CSP 禁了远程脚本和 eval，这一层是现有的主要防线。

## 方案

### 总的做法

1. 连接参数里的机密全部换成**编号**。编号有两种：保险箱条目编号（存好的），和后端发的临时编号（用户刚输入、暂存在后端内存里的）。
2. 后端在连接时按编号取原文，直接放进内核的 `Auth`，用完清零。
3. 去掉“按编号读出原文”的接口；要判断有没有、要复制、要比较的地方，各给一个不返回原文的操作。
4. `known_hosts` 和 `sync.session` 不是这次的对象，仍然能读，但读的接口只认这两条。

### 接口（`packages/ui/src/types.ts`）

```ts
/** 机密的编号：保险箱条目 id（如 srv_ab12.password），或 hold 返回的临时编号（tmp_ 开头） */
export type SecretRef = string;
export type SecretKind = 'password' | 'privateKey' | 'passphrase';

export type AuthConfig =
  /** password 为 null 表示不带密码（原来的空字符串） */
  | { type: 'password'; password: SecretRef | null }
  | { type: 'key'; privateKey: SecretRef; passphrase?: SecretRef | null; password?: SecretRef | null };

export interface SecretStore {
  /** 为 false 时没有保险箱（网页版）：has 恒为 false，set / copy 到保险箱不可用，暂存照常可用 */
  readonly available: boolean;
  has(id: string): Promise<boolean>;
  set(id: string, secret: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** 把 from（条目或临时编号）的内容写进保险箱条目 to，后端核对写入成功；两头的种类必须一致 */
  copy(from: SecretRef, to: string): Promise<void>;
  /** 两条内容是否相同；只接受编号，不接受原文（否则成了猜密码的工具） */
  same(a: SecretRef, b: SecretRef): Promise<boolean>;
  /** 把用户刚输入的内容交给后端暂存，返回临时编号；只存在内存里，应用退出即失效 */
  hold(kind: SecretKind, secret: string): Promise<SecretRef>;
  release(ref: SecretRef): Promise<void>;
  /** 读不属于登录机密的受保护记录，只认 known_hosts 和 sync.session，其他编号报错 */
  readRecord(id: 'known_hosts' | 'sync.session'): Promise<string | null>;
  /** 同原来的 setIf，只认 readRecord 能读的条目 */
  setIf?(id: string, expected: string | null, text: string): Promise<boolean>;
}

// SshBackend：
pickPrivateKeyFile?: () => Promise<{ name: string; key: SecretRef } | null>;
inspectPrivateKey?: (key: SecretRef, passphrase?: SecretRef | null) => Promise<PrivateKeyInfo>;
```

`get` 删掉，不留别名。`ConnectOptions` 的其他字段、`onKeyboardInteractive`、`SyncPlatform` 都不变。

种类按编号判断：保险箱条目看后缀（`.password` / `.privateKey` / `.passphrase`），临时编号看 `hold` 时给的种类。后端在每个用到编号的地方核对种类：密码的位置只收密码，私钥的位置只收私钥。这样 `known_hosts`、`sync.session`、私钥原文都不可能被当成密码发给服务器。

### 后端怎么取

**内核**：加 `crates/ssh-core/src/held.rs`，一个放临时机密的表（编号 → 种类 + 原文）：编号是 `tmp_` 加 128 位随机数；原文丢弃时清零；最多 256 条，满了丢最早的（被丢的那条下次用到时按“不存在”处理，见“错误和取消”）。纯数据结构，原生和 WASM 都能编，桌面端和 `crates/ssh-wasm` 共用。`Auth` 和认证流程不改。

**桌面端**（`apps/desktop/src-tauri/src`）：

- `secrets.rs` 的 `Secrets` 加 `has`、`copy`、`same`、取原文给连接用的 `resolve(ref, kind)`（返回值包在 `Zeroizing` 里）；临时表挂在它旁边，一起注册成应用状态。
- 命令：加 `secret_has`、`secret_copy`、`secret_same`、`secret_hold`、`secret_release`；`secret_get` 改名 `secret_read_record`，只放行 `known_hosts` 和 `sync.session`；`secret_set_if` 同样只放行这两条（它带一个“和预期值相同才写”的比较，放开就能拿来猜密码）。新命令登记到 `lib.rs` 的 `generate_handler!`，都是 `async fn`。
- `ssh_connect` 的 `AuthOpts` 字段从原文改成编号。取原文放在网络连上之后、`Connection::connect` 之前（`session.rs` 的 `open`）：连不上网络的连接不读保险箱。
- `key_inspect` 的两个参数改成编号。`local_pick_key_file` 读完文件直接放进临时表，返回文件名和编号。
- 带原文过 IPC 的命令只剩四个：`secret_set`、`secret_hold`、`ssh_auth_answer`、`sync_derive`。

**网页版**（`crates/ssh-wasm`、`apps/web/src/wasm-backend.ts`）：WASM 里放一份线程内的临时表，导出 `holdSecret(kind, value)`、`releaseSecret(ref)`、`sameSecret(a, b)`；`WebSession.connect` 的 `password`、`private_key`、`passphrase` 三个参数改收编号，在 WASM 里取。`wasm-backend.ts` 的 `noSecrets` 改成：`available` 为 false，`has` 恒为 false，`set` / `copy` / `remove` 什么都不做，`hold` / `release` / `same` 转给 WASM，`readRecord` 返回 null。`inspectPrivateKey` 网页版仍不提供。

**假后端**（`packages/ui/src/mock`）：`MockSecrets` 实现同一套，临时表是一个 `Map`；`readRecord` 对其他编号同样报错，这样在 `?mock` 和单元测试里就能发现误用。假的 `connect` 按编号取出内容再做它那几个约定的判断（密码是 `wrong` 之类）。`mock-sync.ts` 的 `MockVault` 自己还要读原文（假同步平台要用），给它留一个不在 `SecretStore` 接口里的内部方法。

### 界面逻辑怎么改（都在 `packages/ui/src/core`）

- **`connect.ts` 的 `resolveAuth`**：`secrets.get` 换成 `secrets.has`，有就返回条目编号，没有就照旧（密码返回 `null`，私钥弹框）。`KeyLibrary.load` 换成“清单里有这把、保险箱里有这条就返回两个编号”。`isBlankPassword` 改成判断 `null`。`askServerPassword`：勾了记住且有服务器编号就 `set` 后返回条目编号，否则 `hold` 后返回临时编号。
- **临时编号的生命周期**：加 `core/held-secrets.ts`，在前端给临时编号计数（复制会话时两个标签会共用同一个编号），计数归零才调 `release`。会话关闭、认证失败后丢掉密码（`withoutPassword`）、重连换了新的认证信息、测试连接结束、弹框取消，都要减一次。漏了也只是多占一条，应用退出或表满时自然清掉。
- **`session-manager.ts`**：`entry.options.auth` 里只有编号。`authForReconnect`、`withoutPassword`、`askPassword` 的逻辑不变，只是搬的是编号。
- **弹框**（`components/common/Dialogs.tsx`）：密码框、私钥框在提交时就把内容交走（`set` 或 `hold`），`PasswordResult`、`KeyResult` 里放编号；桌面端选的私钥文件从头到尾只有编号。取消时释放已经暂存的。二次验证框不变。
- **连接编辑框**（`EditConnectionDialog.tsx`）：“有没有保存过”用 `has`；测试连接的 `buildAuth` 用编号，表单里新输入的先 `hold`、测完释放；保存时新密码照旧 `set`。
- **私钥库**（`key-library.ts`）：`add` 收编号：`inspectPrivateKey(编号)` → 按指纹查重 → `copy(临时编号, <私钥 id>.privateKey)`，口令同理 → 释放临时编号。`migrateServerKeys`：`inspectPrivateKey(旧条目编号)`；认不出指纹的私钥原来按原文比，改用 `same`；写新条目用 `copy`（后端在同一把锁里写入并核对，代替“写完读回来比”）；顺序不变，先写新的、记到服务器上、再删旧的。
- **回收站清理**（`hosts-store.ts` 的 `purgeExpiredTrash`）：`get` 换成 `has`。
- **主机密钥、同步令牌**（`known-hosts.ts`、`sync/engine.ts`）：`get` 换成 `readRecord`，别的不动。
- **AI 接入**（`ai-channel.ts`）：`authFor` 的类型跟着 `AuthConfig` 变，逻辑不动。转接进程和套接字不用改。改完以后 AI 开的连接和手动的一样，机密不经过主窗口的 JS。
- **导入**（`ImportDialog.tsx`）：不变，逐条 `set`。
- **导出**：不变。以后做“加密导出带密码”（[security.md](../handbook/security.md#加密选型) 里排着的）时，加密在后端做，前端只拿到密文，不需要读原文的接口。
- **跳板机**：现在不生效。以后做的时候，跳板机那一跳的认证信息照同样的办法传编号，不新开读原文的口子。

### 错误和取消

- **编号对应的内容不存在**（条目刚被同步删了、临时编号已释放或被挤掉）：密码、口令按“没有”处理：密码当作不带密码去连，服务器要密码时走现有的弹框流程；口令当作没填，内核照常报“需要口令”。私钥不存在则连接失败，报「无法读取私钥：保险箱中已无该条目，请重新选择私钥」，用户重连时 `resolveAuth` 的 `has` 为 false，照常弹框。
- **保险箱读不了**（钥匙串拒绝、文件损坏）：连接失败，报「无法读取保险箱：」加原因。现在这种情况是悄悄当作没存密码、弹密码框，改完以后会明说。
- **种类不对**（密码的位置给了私钥编号之类）：连接失败，报「连接参数无效」。正常界面不会出现，是给误用和恶意调用准备的。
- **取消**：不变，`signal` → `ssh_connect_cancel`。已经取出的原文在 `Auth` 里，随连接的 future 丢弃而清零。
- **界面按文字认的那几句报错**（「认证失败」开头、要密码、私钥之后要密码、主机密钥）都不动。

上面三句新报错是给用户看的文案，施工时按文案标准过一遍 humanizer-zh 再定稿。

### 跨平台守则

- 守则 1：新能力都加在 `types.ts` 的接口上，三个实现都补；`packages/ui` 不碰 Tauri。
- 守则 2：临时表在内核 crate 里，能编成 WASM；Tauri 命令只做薄包装。
- 守则 4：计数、认证信息的拼装都在 `core/`，组件只在提交时调一次。
- 守则 5：不新增本地存储。
- 守则 3、6：不涉及。

## 兼容与迁移

- **数据格式不变**：`vault.json`、连接清单、私钥库清单、同步记录都不动，没有迁移。条目编号的命名也不变，新版和旧版可以来回换。
- **同步接口不变**，不影响同步服务和其他设备。
- **桌面端前后端是一起打包的**，不需要前端新、后端旧的兼容。

分四步，每步能单独合并、单独验：

1. **加能力，不改行为。** 内核的临时表；桌面端的新命令和 `Secrets` 的新方法；`types.ts` 的 `SecretStore` 加 `has`、`copy`、`same`、`hold`、`release`、`readRecord`（`get` 先留着）；三个实现补齐；单元测试。验：`scripts/check.sh ui core desktop web`。
2. **连接路径换成编号。** `AuthConfig` 改型；`ssh_connect`、`WebSession.connect`、假后端改收编号；`resolveAuth`、`askServerPassword`、会话管理、测试连接、弹框、AI 接入跟着改；加前端的计数。这一步最大，三个后端必须同一次改完。验：同上，再在 `?mock` 里把连接、重连、复制会话、要密码、私钥加密码、二次验证、测试连接走一遍；桌面端请所有者用真实服务器试。
3. **私钥库和选文件换成编号。** `pickPrivateKeyFile`、`inspectPrivateKey`、`KeyLibrary.add`、`migrateServerKeys`。验：`scripts/check.sh ui core desktop`；`?mock` 里导入、选择、删除走一遍。
4. **关门。** 删掉 `SecretStore.get`；`secret_get` 改成 `secret_read_record` 并加白名单；`secret_set_if` 加白名单；`known-hosts.ts`、`sync/engine.ts`、`purgeExpiredTrash` 换接口；守则检查加进 `scripts/check-guards.sh`；更新 [security.md](../handbook/security.md)（删掉这条缺口，补上“不防什么”）、[architecture.md](../handbook/architecture.md) 的“机密的流向”、[key-library.md](key-library.md) 和 [sync.md](sync.md) 里写到接口的地方。

第 2 步合并后大部分好处已经到手；第 4 步之前 `secret_get` 还在，“前端拿不到”这句话要等第 4 步才成立。

## 测试

**类型上保证**：`AuthConfig` 没有放原文的字段，`SecretStore` 没有 `get`。漏改的地方编译不过。

**守则检查**（加进 `scripts/check-guards.sh`，第 4 步）：

- `packages/ui/src` 里（测试和 `mock/` 除外）`readRecord(` 只许出现在 `core/known-hosts.ts` 和 `core/sync/`。
- `apps/desktop/src-tauri/src` 里不许再有 `fn secret_get`；`Secrets` 取原文的 `resolve(` 只许在 `secrets.rs`、`session.rs`、`commands.rs` 的 `key_inspect` 里出现。
- `apps/desktop/src/tauri-backend.ts` 里 `secret_set`、`secret_hold` 这两个带原文的命令名各只出现一次。

**Rust 单元测试**：

- `secret_read_record` 对 `<id>.password`、`.privateKey`、`.passphrase` 报错；`secret_set_if` 同样。
- 按编号取原文：种类不对的拒绝（`known_hosts` 当密码、私钥条目当密码、密码条目当私钥）；不存在时密码和口令返回“没有”、私钥报错。
- 临时表：释放后取不到；满 256 条丢最早的；`same` 不接受原文。
- `copy`：写入后内容一致；种类不一致拒绝；目标是保留条目时拒绝。
- 桌面端会话层（`session.rs` 的测试走真实连接路径，要先 `scripts/test-sshd.sh start`）：用内存钥匙串建一个保险箱，放一把私钥，只给编号能连上测试服务器。

**界面单元测试**（`packages/ui/src/core/__tests__`）：

- 金丝雀：假保险箱里放带特殊标记的密码、私钥、口令，把连接、重连、复制会话、AI 开标签、测试连接、私钥库导入、旧数据搬家各走一遍，断言标记没有出现在传给 `backend.connect` 的任何参数里，没有出现在任何本地存储的写入里，假保险箱也没有收到过读原文的调用。
- `connect.test.ts`、`session-manager.test.ts`、`key-library.test.ts` 现有的用例改成编号后照样通过；加：临时编号在标签关闭、认证失败、取消时释放，复制会话后关掉其中一个不影响另一个。
- 同步密码框：提交后输入状态清空。

**网页版**：`scripts/check.sh web`（`scripts/e2e-web-ssh.mjs` 经中转连测试服务器，用新的参数形式）。

**验不了的**：真实窗口里 JS 堆的内容。这要对运行中的应用做内存快照，调试版只看不动，不做；靠上面的类型、守则和金丝雀测试推断。桌面端真实服务器上的连接、二次验证，请所有者试。

## 放弃的做法

- **前端只传服务器编号，后端自己查连接清单再取机密**（分册里原来的写法）：连接清单存在前端的本地存储里，后端没有；要做就得把清单搬进后端，是数据存放位置的大改动，和这次的目标无关。传条目编号能达到同样效果。以后要做“密码绑定服务器”时再考虑。
- **保留 `get`，只在文档里说不许用**：命令还在，窗口里的脚本就还能读，等于没改。
- **桌面端用系统原生的输入框收密码**：能做到输入的密码也不进 JS，但界面要另做一套、每个平台各一份，和“界面共用”的方向相反，换来的只是少经手一次。
- **取原文推迟到主机密钥校验通过之后**：要改内核的 `Auth` 和认证流程，好处是原文在内存里少待几秒，不值得。
- **把同步的网络请求搬进 Rust，让 `sync.session` 也不经过前端**：[architecture.md](../handbook/architecture.md#跨平台守则) 里写明同步的合并和调度留在前端，搬动是另一个量级的事。
- **把 FinalShell 密码的解密搬进 Rust**：导入器是各平台共用的 TS 代码，来源文件本身等于明文，搬了没有实际好处。

## 对其他平台的影响

- 网页版：见“网页版能得到什么”。行为不变，仍然不保存任何机密。
- Windows、手机：接口和界面逻辑共用；后端只要实现同一组命令。手机上切后台时进程可能被杀，临时表跟着没了，回来重连时按“不存在”处理、重新问一次，流程已经覆盖。
- 同步服务：不涉及。

## 取舍和风险

**推荐做，四步都做。** 理由：这是保管登录凭据的软件，“解密后的机密常驻界面层、任何窗口一条命令能读空保险箱”是现有设计里最不该留的一处；改动不动数据格式、不改界面，用户感觉不到变化；连接路径上的代码反而更简单（界面不再搬运原文）。

风险：

- **第 2 步改的是连接主路径**，三个后端加会话管理一起动，出错就是“连不上”。靠现有的连接测试加金丝雀测试兜底，合并后请所有者在自己的几台服务器上把密码、私钥、私钥加密码、二次验证各连一次。
- **保险箱读不了时的表现变了**：从“悄悄弹密码框”变成“明确报错”。这是有意的，但所有者第一次遇到钥匙串弹框点了拒绝时会看到新的报错。
- **临时编号漏释放**：只影响内存里多留一条，有上限，应用退出清空。
- **容易被说过头**：改完以后不能对外说“界面层被攻破也拿不到密码”，准确的说法见“这次改动防的是什么，不防什么”。分册和以后的介绍文字按那一节写。

### 所有者拍板的（2026-12-16，都按推荐）

1. **以后不能在界面里查看已经保存的密码。** 现在没有这个功能（编辑连接时只显示圆点），但改完以后是做不了，不是没做：读原文的口子关掉了。**接受。**真要看的时候，另做一个要系统验证（指纹或登录密码）才放行的专门入口，不走普通接口。
2. **保存的密码暂不和服务器地址绑在一起。** 绑了以后，窗口里的恶意脚本也没法让后端拿着密码去连别的服务器（上面“不防什么”的第 2 条）；代价是改了服务器的地址、端口或用户名以后要重新输入一次密码，还要改保险箱条目的格式、加迁移，同步也要跟着改。**这次不做**：现在是所有者自用，窗口里有恶意脚本时它本来就能直接操作已连接的终端，多堵这一条换不来多少；记进已知缺口，开放给别人用之前再评估。

排期：开放给别人用之前做。动手时和别的在改连接主路径的工作错开，避免冲突。
