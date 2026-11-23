# 二次验证（SSH 键盘交互认证）和「私钥 + 密码」

> 2026-11-24。所有者批准了界面设计稿和这两项功能。内核、桌面端、网页端、假后端都已做。

## 问题

1. **开了二次验证的服务器连不上。** Google Authenticator、Duo 这类 PAM 模块用 SSH 的键盘交互认证（keyboard-interactive，RFC 4256）问验证码。内核只会 none、密码、私钥三种，报「该服务器仅允许键盘交互认证……EverShell 暂不支持该认证方式」。需求文档 3.1 要求做。
2. **只用键盘交互问密码的服务器连不上。** 很多走 PAM 的服务器关了 `PasswordAuthentication`、开着 `KbdInteractiveAuthentication`，密码也是经键盘交互问的。WinSCP 默认「用密码回答第一个提示」就是为这种服务器。
3. **`AuthenticationMethods publickey,password`（私钥通过后还要密码）界面没接上。** 内核早就支持（`Auth::PrivateKey` 的 `password`），界面的私钥登录不带密码，报「私钥已通过验证，服务器还要求密码认证，当前连接未提供密码」。

## 协议流程

RFC 4256：客户端发 `USERAUTH_REQUEST`（方式 `keyboard-interactive`），服务器回零到多轮 `INFO_REQUEST`（名称、说明、若干提示，每个提示带“是否回显”），客户端每轮回 `INFO_RESPONSE`（每个提示一个回答），最后服务器回成功或失败（失败可能带 partial success，表示这一步过了、还要别的）。

内核 `crates/ssh-core/src/lib.rs` 的 `authenticate` 的顺序：

1. **none**：和以前一样先问一句（[none-auth.md](none-auth.md)），放行就结束。服务器在这一步列出它接受的方式。
2. **按认证配置走第一步**：
   - **密码**：服务器接受 `password`（或者没列方式）时照旧用密码认证；密码为空照旧不发、报「认证失败：服务器要求输入密码」，界面弹密码框。服务器不接受 `password`、接受 `keyboard-interactive` 时改走键盘交互，保存的密码作为“自动回答”的候选（见下）。两样都不接受时说明服务器接受什么。
   - **私钥**：照旧用私钥认证。服务器不接受私钥时报错说明它接受什么，**不**自动改走键盘交互：用户选的是私钥，改认证方式由用户决定。
3. **部分成功（多重认证）**，最多接着走 6 步，防止服务器无限要下去：
   - 私钥过了、服务器还要 `password`、连接带了密码：用密码。
   - 服务器还要 `keyboard-interactive`：走键盘交互（这是最常见的二次验证：私钥或密码之后问验证码）。
   - 私钥过了、服务器还要 `password`、连接没带密码：报 `Error::KeyNeedsPassword`「私钥已通过验证，服务器还要求输入密码」，界面问一次密码再带着私钥和密码重连。
   - 其他组合：报「……已通过验证，服务器还要求……认证，EverShell 暂不支持这种多重认证」。

### 键盘交互的每一轮

- **没有提示的一轮**：回一个空回答（RFC 4256 3.4 节要求），不打扰用户。
- **像密码的提示**：只有一个提示、不回显、文字含 `password` 或「密码」（不区分大小写），且不含 `one-time`、`one time`、`otp`、「一次性」「验证码」（pam_oath 的提示是 `One-time password (OATH)`，不能拿登录密码去答）：
  - 连接带了密码、这次键盘交互里还没自动答过：直接用保存的密码回答，不弹框。
  - 连接没带密码、还没问过用户任何东西：停下，按“要密码”处理（密码配置报 `AuthFailed(PasswordRequired)`，私钥配置报 `KeyNeedsPassword`），界面照现有流程弹密码框、能勾「记住密码」，拿到密码后重连，下一次就自动回答了。已经问过用户（比如先问了验证码）的，不再中途停下，交给界面问。
  - 同一次键盘交互里第二次出现像密码的提示：交给界面问，不再拿同一个密码反复去试（免得服务器的防暴力破解多记几次失败）。
- **其他提示**：通过 `ConnectConfig.prompter` 交给界面，等用户回答或取消。没有 `prompter`（内核的调用方没接界面）时报「服务器要求键盘交互认证（常用于二次验证），当前连接无法输入验证信息」。
- 一次键盘交互最多 20 轮、每轮最多 10 个提示，超过报错中止。回答的个数和提示对不上时报错中止。

### 结束时的报错

| 情况 | 报错 | 界面怎么办 |
|---|---|---|
| 只用保存的密码自动答过、服务器说失败 | `AuthFailed(Password)`「认证失败：用户名或密码不正确」 | 同密码不对：输过的密码不留着，重连时再问 |
| 用户答过、服务器说失败 | `AuthFailed(Verification)`「认证失败：验证信息不正确」 | 报错停下；点重连再问一遍 |
| 一轮都没问、服务器直接拒绝 | `AuthUnsupported`「服务器不接受键盘交互认证」 | 报错停下 |
| 用户点了取消 | `AuthCancelled`「已取消验证」 | 标签显示「连接已取消」，状态条「未连接」 |
| 2 分钟没回答 | `Timeout`「2 分钟内未输入验证信息，已取消连接」 | 弹框自动关掉，报错停下 |

`AuthFailed` 开头都是「认证失败」，但界面只在文字是「认证失败：服务器要求输入密码」时才弹密码框（`core/connect.ts` 的 `needsPassword`），验证码答错不会被当成“要密码”。

### 时限

- 认证的 30 秒（`ConnectConfig.auth_timeout`）只算等服务器的时间，等用户输入的时间不算。
- 每次提问最多等 2 分钟（`ConnectConfig.prompt_timeout`），到时中止连接。OpenSSH 服务器默认 `LoginGraceTime 120`，用户拖太久服务器会先断开，报「认证过程中连接已被服务器关闭」。

## 接口

### 内核 `crates/ssh-core`

- `ConnectConfig` 加 `prompter: Option<Prompter>` 和 `prompt_timeout: Duration`（默认 2 分钟）。
- `Prompter::new()` 返回 `(Prompter, UnboundedReceiver<KbdQuestion>)`：内核每问一次往通道里放一个 `KbdQuestion { request, reply }`，调用方把 `request` 交给界面，拿到回答后 `reply.send(Some(KbdAnswers::new(回答)))`，取消送 `None`；`reply` 被丢掉也算取消。用通道而不是回调，是因为浏览器里的 JS 函数不能跨线程，通道两头各自在本平台的任务里跑。
- `KbdRequest { name, instructions, prompts: [KbdPrompt { prompt, echo }] }`，序列化成驼峰字段给界面。文字已经清理过（见“安全”）。
- `KbdAnswers`：用户的回答，不派生 `Debug`，被丢弃时清零。
- 新的错误：`AuthFailed(AuthFailure::Verification)`、`KeyNeedsPassword`、`AuthCancelled`。原来带「EverShell 暂不支持键盘交互认证」的文字都删掉了。

### 界面 `packages/ui/src/types.ts`

```ts
export interface KeyboardInteractiveRequest {
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
}
// ConnectOptions 加：
onKeyboardInteractive?(req: KeyboardInteractiveRequest): Promise<string[] | null>; // null 表示取消
// AuthConfig 的私钥加：
{ type: 'key'; privateKey: string; passphrase?: string; password?: string }
```

### 桌面端

- `ssh_connect` 用来推终端输出的那条 `Channel` 多一种消息：`{ "kbd": { "id": 1, "name": "…", "instructions": "…", "prompts": [{ "prompt": "…", "echo": false }] } }`。
- 新命令 `ssh_auth_answer(id, answers)`：`answers` 是字符串数组，取消传 `null`。Rust 收到后马上包成 `KbdAnswers`，交给等着的那次连接。
- 等回答的表在 `apps/desktop/src-tauri/src/session.rs` 的 `SessionManager` 里；那次连接结束（连上、失败、取消、超时）时把它留下的条目都删掉，迟到的回答被忽略。
- `tauri-backend.ts`：连接参数里没给 `onKeyboardInteractive` 时直接回 `null`（取消）。

### 网页端

`crates/ssh-wasm` 的 `WebSession.connect` 最后加一个可选参数 `onKeyboardInteractive`（JS 函数，收到请求对象，返回 Promise）。WASM 里起一个本地任务从 `Prompter` 的通道收问题、调 JS 函数、等 Promise；Promise 给 `null`、给的不是字符串数组、或者抛错都算取消。网页端没有保险箱，“自动回答”用的是这次会话里输过的密码。

## 界面

所有者批准的设计稿：

- `Dialogs.tsx` 的 `keyboardInteractive`，样式同现有密码框。标题「二次验证」；第一行「服务器 用户名@主机 要求输入以下信息：」；服务器给的名称、说明、每个提示原样（清理后）放进灰底等宽字体的框里（可能是英文）；每个提示一个输入框，回显的显示明文、不回显的显示圆点；下面一行灰字「以上提示由服务器提供。验证码不会保存。」；按钮「取消」「确定」，回车确定。一次问几项就排几个输入框，两项以上时每个输入框上面用小字标出对应的提示。
- 弹框经 `Modal.tsx`，登记在模态窗栈里：开着时终端不抢焦点，⌘W 关掉的是弹框（等于取消）。
- `core/session-manager.ts` 的 `setKeyboardInteractivePrompt`，照 `setPasswordPrompt` 的样子；`App.tsx` 接到 `dialogs.keyboardInteractive`。问的时候标签保持「正在连接」。这次连接结束（超时、出错、标签被关掉）时弹框跟着关掉。
- 连接编辑框的「测试连接」也接上同一个弹框，开二次验证的服务器能测。

### 「私钥 + 密码」

- 内核报 `KeyNeedsPassword` 时，`session-manager.ts` 照不带密码时的流程问一次密码（`setPasswordPrompt` 挂的那个密码框，「记住密码」照旧），把密码放进私钥认证的 `password` 再重连。一轮连接只问一次；密码不对报错停下，输错的密码不留着。
- 记住的密码存在这台服务器的密码条目 `<服务器 id>.password`，数据格式不变。`core/connect.ts` 的 `resolveAuth` 对私钥认证也取这一条，下次直接带上。
- 编辑连接保存时：认证方式一直是「公钥」的，不再删这一条（它现在是“私钥之后的密码”）；从「密码」改成「公钥」的照旧删掉。

## 安全

- **服务器给的提示是不可信文字**：内核用 `text::untrusted_multiline` 清理：换行统一成 `\n` 保留（Duo 这类说明是多行的），制表符换成空格，其他控制字符、改变文字方向的字符、零宽字符删掉；名称最多 200 个字符、说明 2000、每个提示 300，超出截断。界面再清理一遍（`core/keyboard-interactive.ts`，防的是别的后端），只当纯文本显示，不拼进 HTML。
- **回答不保存、不进日志**：`KbdAnswers` 没有 `Debug`；桌面端命令不打印参数；内核和桌面端里的回答用完（被丢弃时）清零。交给 russh 编码发送的那一份、IPC 传参时的 JSON 缓冲不在控制之内，和密码一样。JS 字符串清不掉，弹框关掉后不再持有。
- **不反复拿密码去试**：自动回答一次键盘交互里只用一次，并且只回答“像密码”的那种提示。
- **等待有时限**：每次提问 2 分钟；取消就中止连接，不会换一种方式接着试。
- 主机密钥校验在认证之前，键盘交互不改变这一点：没确认的服务器连提示都看不到。

## 放弃的做法

- **键盘交互优先于密码认证**（OpenSSH 客户端默认 `keyboard-interactive` 排在 `password` 前面）：已经能用密码登录的服务器行为会变，不划算。只在服务器不接受 `password` 时才用键盘交互。
- **服务器不接受私钥时自动改走键盘交互**：用户选的是私钥，弹出“二次验证”问密码会让人以为私钥没问题。报错说明服务器接受什么，让用户自己改。
- **记住验证码**：验证码每次不同，记了也没用；静态的回答（比如 PAM 问的安全问题）也不记，免得机密进连接清单。

## 测试

- 内核（`crates/ssh-core/tests/shell.rs`，russh 自带的服务端扮成各种服务器）：只用键盘交互问密码时自动回答且不弹框；问验证码时交给界面、答对能连上、答错报「验证信息不正确」；连问两轮；取消；超时；没接界面时报错；私钥之后问验证码；私钥之后要密码（有密码就用，没有报 `KeyNeedsPassword`）；没带密码时遇到密码提示停下要密码；提示里的控制字符被清掉；一次性密码的提示不会被当成密码。
- 桌面端（`apps/desktop/src-tauri/src/session.rs` 的单元测试）：提问经回调送出、回答送回、连接结束后表里不留条目、迟到的回答被忽略。
- 界面：`core/__tests__/keyboard-interactive.test.ts`（清理文字、像不像密码）、`connect.test.ts`（`needsPassword`、`needsKeyPassword`、私钥认证带上保存的密码）、`session-manager.test.ts`（问的时候保持「正在连接」、取消显示「连接已取消」、连接结束时弹框的 signal 被中止、私钥 + 密码问一次后重连）。
- 假后端：主机名含 `otp` 要求输入验证码 123456；含 `keypass`（且用私钥登录）在私钥之后再要密码，密码填 `wrong` 报密码不对（见 `mock-backend.ts` 开头的注释）。
- 本机 test-sshd 是 macOS，键盘交互走系统 PAM 要真实密码，测不了；真服务器上的二次验证请所有者用自己的服务器试。
