# 旧加密算法：连接只支持旧算法的老设备

> 2026-12-16 所有者批准（设计稿：https://claude.ai/artifact/Gx9dx2znSiheVmm9SrF2eg ，四块都按推荐的方案：连不上时弹框、「高级」页一个勾选框、状态栏黄色小标签、旧算法五类全开）。大方向是 2026-12-09 定的：默认不变，按服务器单独打开，打开后像 OpenSSH 那样“追加”（对方支持新算法时仍用新算法），用到旧算法时状态栏标黄。

## 问题

2026-12-09 的兼容性实测（[compatibility.md](../handbook/compatibility.md#ssh-算法)）：服务器只开下面任何一类旧算法，EverShell 都连不上，卡在密钥交换，报「无法与服务器协商…，双方没有共同支持的算法」：

- 密钥交换 `diffie-hellman-group14-sha1`、`diffie-hellman-group1-sha1`、`diffie-hellman-group-exchange-sha1`
- 加密 `aes128-cbc` / `aes192-cbc` / `aes256-cbc`、`3des-cbc`
- 校验 `hmac-sha1`
- 主机密钥 `ssh-dss`

老交换机、防火墙、路由器、嵌入式设备常常只有这些。只有 `ssh-rsa`（SHA-1 签名）主机密钥、1024 位 RSA 主机密钥的已经能连，不在这次范围里。russh 本身不支持的（`hmac-md5`、`arcfour`、`blowfish-cbc` 之类）这次也不支持。

## 方案

### 算法列表（内核）

`crates/ssh-core` 的 `ConnectConfig` 加 `set_legacy_algorithms(bool)`，默认关：

- **关**：协商列表就是 russh 的 `Preferred::DEFAULT`，和现在一字不差。
- **开**：在默认列表每一类的**后面**追加旧算法，新算法仍排在前面，服务器支持新算法时照旧选新算法（协商规则是按客户端的顺序取第一个双方都有的）：
  - 密钥交换：`ecdh-sha2-nistp256`、`ecdh-sha2-nistp384`、`ecdh-sha2-nistp521`、`diffie-hellman-group14-sha1`、`diffie-hellman-group-exchange-sha1`、`diffie-hellman-group1-sha1`
  - 加密：`aes256-cbc`、`aes192-cbc`、`aes128-cbc`、`3des-cbc`
  - 校验：`hmac-sha1-etm@openssh.com`、`hmac-sha1`
  - 主机密钥：`ssh-dss`

  列表写成常量放在一个文件里（如 `crates/ssh-core/src/legacy.rs`），状态栏判断“用了旧算法”用同一份常量。ECDH 不算弱算法（OpenSSH 默认就带），放在这里只是因为我们的默认列表没有它；用到它不标黄。

根 `Cargo.toml` 给 russh 加特性 `hash-sha1`、`cipher-aes-cbc`、`cipher-3des`、`key-dsa`、`kex-ecdh`（所有者 2026-12-16 定五类全开）。2026-12-09 量过网页版 WASM 包（`wasm-release`，gzip -9）：基线 3,402,033 字节（gzip 后 969,971）；全开 3,522,977（gzip 后 995,291），多约 121 KB（gzip 后约 25 KB）。分项见设计稿。Mac 版的变化可以忽略。

**连不上时认出“开了就能连”**：协商失败（`NoCommonAlgo`）且开关没开时，看服务器给的这一类列表里有没有上面追加的算法。有，就报新的错误 `Error::LegacyAlgorithms { kind, offered }`（`offered` 只列旧算法，名字过一遍 `text::untrusted`）；没有，照旧报现在的错。开关开着仍协商失败的，照旧报现在的错。russh 只告诉我们第一类失败的算法，所以弹框里只能列这一类；开了开关会一次追加全部四类，不会连着弹几次。

**连上后告诉界面用了哪些旧算法**：`client::Handler::kex_done` 的 `Names` 里有协商出的密钥交换、主机密钥、加密、两个方向的校验算法，记下落在旧算法列表里的（ECDH 除外），随连接结果交给界面（桌面端 `Connected`、网页端 `WebSession.connect` 的返回值各加一个 `legacy` 列表，元素是 `{ kind, name }`）。重新协商密钥（rekey）时更新。

### 平台接口（`packages/ui/src/types.ts`）

- `ConnectOptions` 加可选的 `legacyAlgorithms?: boolean`，不给就是关。
- 新增 `LegacyAlgorithmsError`（照 `HostKeyError` 的做法：桌面端 `tauri-backend.ts`、网页端 `wasm-backend.ts` 把 Rust 的结构化错误 `{ kind: 'legacyAlgorithms', message, algorithmKind, offered }` 转成它），带 `algorithmKind`（哪一类协商失败：`kex`、`hostKey`、`cipher`、`mac`）和 `offered`（服务器给的旧算法）。
- `SshSession` 加只读的 `legacyAlgorithms?: { kind, name }[]`（桌面端取 `ssh_connect` 返回的 `legacy`，网页端取 `WebSession.legacyAlgorithms`）；会话管理的 `SessionInfo.legacy` 每次开始连接时清空、连上时从它取，没用到旧算法时是空的。
- 网页端 `WebSession.connect` 在参数最后加可选的 `legacy_algorithms`，原来的调用不用改。

### 数据格式

连接清单（`evershell.hosts.v1`）里每台服务器的 `advanced` 加一个字段：

```ts
legacyAlgorithms: boolean; // 允许旧加密算法，默认 false
```

- **不升格式版本**：`DEFAULT_ADVANCED` 里加 `legacyAlgorithms: false`，`normalizeHosts` 本来就是 `{ ...DEFAULT_ADVANCED, ...s.advanced }`，旧数据读进来自动是 `false`，不需要迁移。
- **老版本读到新数据**：连接清单的 `normalizeHosts`、同步的 `collections.ts` 和 `merge.ts` 都是整体展开 `advanced`，不认识的字段原样留着；老版本编辑这台服务器再保存也不会丢（施工时用测试确认这一点，不成立就要改成升版本）。老版本连接时不认这个字段，照旧连不上、报旧的错，不会出别的问题。
- **同步**：随服务器记录同步，在一台设备上打开，其他设备也打开。
- **导出导入**：导出（`importers/export.ts`）本来就带整个 `advanced`；导入 EverShell 导出文件时的白名单 `pickAdvanced` 加上这个字段（只认 `true` / `false`）。FinalShell 等外部来源不导入这一项。
- **快速连接**没有保存的设置，只能「仅本次允许」，记在这个标签上：同一个标签里重新连接、复制会话时沿用，关掉标签就没了。

### 界面（所有者 2026-12-16 定，设计稿第 1～3 块的方案 A）

1. **连不上时弹框**（设计稿第 1 块方案 A）：`core/session-manager.ts` 收到 `LegacyAlgorithmsError` 时，和主机密钥一样弹框问用户，标签保持「正在连接…」：
   - 标题「安全警告」；正文「服务器 192.168.1.1 仅支持旧加密算法，连接的安全性较低。此情况常见于交换机、路由器等旧设备。」「是否使用旧算法连接？」「服务器支持的密钥交换算法：diffie-hellman-group14-sha1」（类别名按 `kind`：密钥交换、加密、校验、主机密钥）。
   - 按钮「取消」「允许并保存」「仅本次允许」，默认按钮是「取消」，回车不会误放行。「允许并保存」把这台服务器的 `legacyAlgorithms` 改成 `true` 并保存，然后重连；「仅本次允许」只记在这个标签上；快速连接只有「取消」「仅本次允许」。取消时和主机密钥取消一样，状态是「未连接」。
   - AI 接入发起的连接碰到这种情况，同样弹框等人点；AI 不能替人允许（和主机密钥一样，[ai-channel.md](ai-channel.md#安全)）。
2. **连接设置**（第 2 块方案 A）：「高级」页终端类型下面加一条分隔线，再加一行「加密算法」☐「允许旧加密算法」，下面一行小字「适用于不支持新算法的旧设备，如交换机、路由器。连接时仍优先使用新算法；实际使用旧算法时，状态栏将标黄提示。」「测试连接」用表单里的值；没勾、服务器又只支持旧算法时，失败提示写「该服务器仅支持旧加密算法，请勾选「允许旧加密算法」后重试」。
3. **状态栏**（第 3 块方案 A）：`SessionInfo.legacy` 不为空时，在「已连接 · 用户@地址」后面加黄色小标签「旧算法」（样式同 AI 徽标，底色 `--warn`）。单击弹出说明框：标题「本次连接使用的旧加密算法」，逐行列出类别和算法名，底部「如服务器已升级，可在连接设置中关闭」和按钮「连接设置…」（打开这台服务器的编辑框、「高级」页；快速连接没有这个按钮）。只用到 ECDH、或开了开关但服务器选了新算法时不标。

### 规格写完后合进主线的功能（2026-12-16 施工时补）

- **小窗、标签移到新窗口**（[tab-windows.md](tab-windows.md)）：搬家的包里 `info.legacy` 和 `options.legacyAlgorithms`（仅本次允许）跟着会话走，`core/session-move.ts` 校验 `legacy` 是数组、每项的类别是四种之一，`legacyAlgorithms` 只认不给或布尔值。小窗的弹框、状态栏标签和说明框和主窗口是同一套（`components/use-session-host.ts` 的 `setLegacyPrompt`），说明框里的「连接设置…」在小窗里也能打开编辑框。
- **完整备份**（[backup.md](backup.md)）：连接记录整条导出，这个字段随之导出；导回时 `core/backup/parse.ts` 的 `cleanAdvanced` 只认 `true`，别的值一律当作没勾；本机和备份里同一台的开关不同算作冲突，照完整备份现有的冲突处理让人选。
- **远程桌面**（[remote-desktop.md](remote-desktop.md)）：用的是另一个连接弹窗（`RdpConnectionDialog`），没有这一项；远程桌面会话的 `legacy` 一直是空数组。
- **复制会话、按最新设置重连**：原标签「仅本次允许」了的，复制出来的标签、重连时都沿用（`session-manager.ts` 的 `keepLegacyOnce`），保存过的服务器也一样。

### 和设计稿不同的地方

- 状态栏标签的字色：浅色模式下 `--warn`（#b25e00）配深色字对比度只有约 3.7:1，改用 `--group-3-fg`（浅色白字约 4.7:1，深色仍是深色字约 8.3:1）。
- 说明框宽 310px（设计稿 300px），让「如服务器已升级，可在连接设置中关闭」和「连接设置…」排在一行。「连接设置…」直接打开编辑框的「高级」页。
- 「允许并保存」除了快速连接，服务器记录已进回收站、或连接清单是只读（由更新版本的 EverShell 保存的）时也不显示，因为存不进去；点了保存却没存上时按「仅本次允许」放行这一次。

## 放弃的方案

- **默认就带旧算法**（FinalShell、meatshell 的做法：全局生效，没有按服务器的开关）：所有者定了默认不变。
- **全局开关**：一台老设备要开，所有服务器都多提旧算法；虽然有新算法时不会被选上，但标黄的意义就弱了。
- **分档**（设计稿第 2 块方案 B）：用户一般说不清设备要哪些算法，选低了仍连不上；弹框流程里也不知道该自动开到哪一档。
- **认出“开了就能连”时先试连一次，把四类算法都列出来**：要在用户同意之前就用旧算法和服务器握手，不做。

## 对其他平台

- 网页端：同一份 Rust 内核编成 WASM，行为一样；包大约多 25 KB（gzip 后）。
- Windows、手机：都走内核，没有平台差异。

## 安全

- 旧算法只对勾了开关（或这次点了允许）的服务器提出；没勾的服务器，协商列表和现在完全一样，多编进去的代码根本走不到。
- 用到旧算法的连接在状态栏一直标着，单击能看到是哪几个。
- 主机密钥校验不放宽：`ssh-dss` 主机密钥照常走「尚未记录 / 已改变」的流程，`known_hosts` 里记成 `ssh-dss` 一行。
- 不支持 DSA 私钥登录（OpenSSH 早就不默认接受）：私钥库对 DSA 私钥的处理不变。
- 施工时同步更新 [security.md](../handbook/security.md)（新增一条：旧算法只能按服务器打开，用到了要标出来）和 [compatibility.md](../handbook/compatibility.md#ssh-算法)。

## 测试

- 内核单元测试：开关关着时协商列表等于 `Preferred::DEFAULT`；开着时每一类都是默认列表在前、旧算法在后；`NoCommonAlgo` 时服务器列表里有旧算法报 `LegacyAlgorithms`，没有报原来的错；`kex_done` 记下的旧算法不含 ECDH。
- 内核连测试服务器（`crates/ssh-core/tests/shell.rs`，russh 的服务端只开旧算法）：开关关着报 `LegacyAlgorithms`，开着能连上并报出用了哪些旧算法；服务端同时开新旧算法、客户端开着开关时选的是新算法、`legacy` 为空。
- 兼容性矩阵：`scripts/compat-matrix.sh` 的旧算法那组（端口 22170–22179，[实测矩阵怎么跑](../handbook/compatibility.md#实测矩阵怎么跑)）每台开关开着都要连上，关着都要报 `LegacyAlgorithms`；`ssh-dss` 主机密钥那台要能记进 `known_hosts`。
- 界面（`core/__tests__`）：旧数据没有这个字段时读成 `false`；带着不认识的字段读进来、编辑、保存后字段还在（模拟老版本）；导入白名单认这个字段；会话管理收到 `LegacyAlgorithmsError` 弹框，「允许并保存」改了服务器设置再连，「仅本次允许」不改设置、同一标签重连时沿用，「取消」是「未连接」；状态栏有 `legacy` 时显示标签。
- 网页版 `?mock`：深色、浅色各看一遍弹框、「高级」页、状态栏标签和说明框。
