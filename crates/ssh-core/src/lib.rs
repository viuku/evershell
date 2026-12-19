//! SSH 内核。
//!
//! 只依赖一条双向字节流，不关心它从哪来：桌面端传 TCP 连接，
//! 网页端传由 WebSocket 中转适配出来的流。同一份代码在原生和 WASM 下都能编译。
//!
//! 一条 [`Connection`] 完成握手和认证后，可以在上面打开交互 shell、执行命令、
//! 开 SFTP 会话和监控采样，它们各自走独立的 SSH channel，互不干扰。

mod auth;
mod charset;
mod flow;
pub mod legacy;
pub mod keys;
pub mod known_hosts;
pub mod monitor;
mod net;
pub mod relay;
pub mod remote_cmd;
pub mod sftp;
mod server_id;
mod text;

use std::borrow::Cow;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, DisconnectReason, Handle, Msg};
use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, ChannelWriteHalf, Disconnect, Preferred};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use zeroize::Zeroize;

pub use auth::{KbdAnswers, KbdPrompt, KbdQuestion, KbdRequest, Prompter};
pub use charset::{Charset, OutputDecoder};
pub use flow::{OUTPUT_ACK_BATCH, OUTPUT_HIGH_WATER, OutputAck};
pub use known_hosts::{HostKey, KnownEntry};
pub use legacy::{LegacyAlgorithm, LegacyKind};
pub use monitor::{
    CpuDetail, CpuGroup, IfaceStat, MonitorDetail, MonitorHandle, MonitorSnapshot, ProcDetail, SocketRow, SocketTable,
    SystemInfo,
};
#[cfg(not(target_arch = "wasm32"))]
pub use net::connect_tcp;
pub use sftp::{FileEntry, FileKind, PermScope, Sftp, TransferProgress};
pub use text::{describe_local_io, untrusted};

/// 错误的文字直接给用户看，都是中文；常见的英文原因翻成了说明，不常见的原文附在中文后面
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{}", text::describe_ssh(.0))]
    Ssh(#[from] russh::Error),
    /// 私钥解不开：要口令、口令不对、认不出来、选成了公钥
    #[error("无法使用私钥：{0}")]
    Key(keys::KeyProblem),
    /// 用户名、密码或私钥不对。界面按开头的「认证失败」认出这种错误
    /// （packages/ui/src/core/connect.ts 的 isAuthFailure，没存密码时据此弹框要密码），改开头要一起改
    #[error("认证失败：{0}")]
    AuthFailed(AuthFailure),
    /// 服务器不接受这种认证方式，或者通过一种以后还要求我们给不了的方式（多重认证）。
    /// 文字不以「认证失败」开头：再问一遍密码也没用
    #[error("{0}")]
    AuthUnsupported(String),
    /// 私钥通过了，服务器还要密码，连接没带密码。界面按这句文字认出来（packages/ui/src/core/connect.ts 的
    /// needsKeyPassword），问一次密码再带着私钥和密码重连，改文字要一起改
    #[error("私钥已通过验证，服务器还要求输入密码")]
    KeyNeedsPassword,
    /// 键盘交互认证（二次验证）时用户点了取消，连接中止
    #[error("已取消验证")]
    AuthCancelled,
    /// 服务器指纹没通过校验，连接在发送密码之前就停下了。界面据此弹确认框或警告
    #[error("{0}")]
    HostKey(Box<HostKeyProblem>),
    /// 没开「允许旧加密算法」，服务器这一类只给了旧算法，打开就能连（docs/specs/legacy-algorithms.md）。
    /// 界面据此弹框问要不要允许；`offered` 是服务器给的那几个旧算法（已清理）
    #[error("无法与服务器协商{}：服务器仅支持旧加密算法（{}）", .kind.label(), .offered.join("、"))]
    LegacyAlgorithms { kind: LegacyKind, offered: Vec<String> },
    #[error("{}", text::describe_io(.0))]
    Io(#[from] std::io::Error),
    /// 建连接时的问题，文字已是完整的中文说明，并写明断在哪一步：解析域名、建立网络连接（「无法建立网络连接：」开头）、
    /// 等服务器的 SSH 标识、协商加密方式、认证过程中断开
    #[error("{0}")]
    Connect(String),
    /// 命令或请求在时限内没完成
    #[error("{0}")]
    Timeout(String),
    #[error("{0}")]
    Sftp(String),
}

/// 认证没通过时，具体是哪一项不对
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AuthFailure {
    #[error("用户名或密码不正确")]
    Password,
    #[error("服务器不接受该私钥，或用户名不正确")]
    Key,
    /// 服务器自报的版本不认这种私钥（老 Dropbear 不认 Ed25519 这类）。`server` 如「Dropbear 2019.78」，
    /// `instead` 如「RSA 或 ECDSA」
    #[error("服务器（{server}）不支持 {key} 私钥，请改用 {instead} 私钥")]
    KeyType { key: &'static str, server: String, instead: &'static str },
    /// 私钥被拒，服务器的软件认不出来，可能是它不认这种私钥（网络设备、嵌入式系统上常见）
    #[error("服务器不接受该私钥，或用户名不正确。部分旧服务器不支持 {key} 私钥，如确认私钥已添加到服务器，请改用 {instead} 私钥")]
    KeyTypeMaybe { key: &'static str, instead: &'static str },
    /// 没给密码（不带密码试过了），服务器要密码。界面只在这一种时弹框要密码
    /// （packages/ui/src/core/connect.ts 的 needsPassword），改文字要一起改
    #[error("服务器要求输入密码")]
    PasswordRequired,
    /// 键盘交互认证里用户输入的验证信息（验证码之类）服务器没接受
    #[error("验证信息不正确")]
    Verification,
}

pub type Result<T> = std::result::Result<T, Error>;

/// 登录用的机密，用完（被丢弃时）清零
pub enum Auth {
    /// 空字符串表示没有密码：只在服务器不要认证时能连上，空密码本身不会发出去
    Password(String),
    PrivateKey {
        pem: String,
        passphrase: Option<String>,
        /// 服务器认可私钥后还要密码时（部分成功，OpenSSH 的 `AuthenticationMethods publickey,password`）接着用它；
        /// 没有就报错
        password: Option<String>,
    },
}

impl Drop for Auth {
    fn drop(&mut self) {
        match self {
            Auth::Password(p) => p.zeroize(),
            Auth::PrivateKey { pem, passphrase, password } => {
                pem.zeroize();
                passphrase.zeroize();
                password.zeroize();
            }
        }
    }
}

#[derive(Debug)]
pub enum ShellEvent {
    /// 远端输出，stdout 和 stderr 合在一起，与真实终端一致。界面处理完要回执，见 [`OutputAck`]
    Data(Vec<u8>),
    /// 会话结束。`code` 是远端给的退出码（没给时为 None）；
    /// `reason` 是整条连接断掉的原因（心跳超时、服务器断开、网络出错），正常退出或自己关闭时为 None
    Exit { code: Option<u32>, reason: Option<String> },
}

/// 怎么校验服务器指纹
#[derive(Debug, Clone)]
pub enum HostKeyCheck {
    /// 按 known_hosts 记录校验（OpenSSH 格式，见 [`known_hosts`]）。
    /// 没记过、对不上、被吊销都会在发送密码之前中止，返回 [`Error::HostKey`]
    KnownHosts {
        host: String,
        port: u16,
        known_hosts: String,
    },
    /// 什么钥匙都接受、只记下指纹。只给连本机测试服务器的测试用，正式连接不能用
    AcceptAny,
}

/// 指纹校验没通过的具体情况
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HostKeyProblem {
    /// 第一次连这台服务器。`other_types`：记过的其它类型的钥匙（通常为空）
    Unknown {
        host: String,
        port: u16,
        key: HostKey,
        other_types: Vec<KnownEntry>,
    },
    /// 和记过的同类型钥匙对不上
    Changed {
        host: String,
        port: u16,
        key: HostKey,
        recorded: Vec<KnownEntry>,
    },
    /// 这把钥匙在记录里被标为吊销
    Revoked { host: String, port: u16, key: HostKey },
}

impl std::fmt::Display for HostKeyProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Unknown { .. } => "需要确认主机密钥",
            Self::Changed { .. } => "主机密钥已改变，已取消连接",
            Self::Revoked { .. } => "主机密钥已被吊销，已取消连接",
        })
    }
}

/// 连接参数里除了地址和认证以外的部分
#[derive(Debug, Clone)]
pub struct ConnectConfig {
    pub host_key: HostKeyCheck,
    /// 多久没收到服务器的任何数据就发一次心跳；None 表示不发
    pub keepalive_interval: Option<Duration>,
    /// 连续几次心跳没有回应就判定断线
    pub keepalive_max: usize,
    /// 从收发版本信息到密钥交换完成最多等多久。端口通、对方却不回 SSH 版本信息时（不是 SSH 服务、被中间设备拦了）
    /// 不设就会一直停在「正在连接」
    pub handshake_timeout: Duration,
    /// 认证（含不带密码先问一次）最多等服务器多久；等用户输入验证码的时间不算在内
    pub auth_timeout: Duration,
    /// 键盘交互认证（二次验证）要问用户时经它交给界面；None 时遇到要人回答的提问就报错
    pub prompter: Option<Prompter>,
    /// 每次问用户最多等多久，到时中止连接
    pub prompt_timeout: Duration,
    /// 连接设置的「允许旧加密算法」：在默认列表后面追加旧算法（[`legacy`]）。默认不允许
    pub legacy_algorithms: bool,
}

/// 心跳间隔的上限。浏览器的定时器超过约 24.8 天会立刻触发，一小时已经足够
pub const MAX_KEEPALIVE_SECS: u32 = 3600;

/// [`Connection::exec_streaming`] 最多留多少字节标准错误
pub const STREAM_STDERR_KEEP: usize = 16 * 1024;

/// 连接“高级”页能选的终端类型。TERM 原样发给服务器，只接受这几种
pub const TERM_TYPES: [&str; 3] = ["xterm-256color", "xterm", "vt100"];

/// 不在 [`TERM_TYPES`] 里的报错
pub fn term_type(name: &str) -> Result<&'static str> {
    TERM_TYPES
        .iter()
        .copied()
        .find(|t| *t == name)
        .ok_or_else(|| Error::Connect(format!("不支持的终端类型：{}", text::untrusted(name, 40))))
}

impl ConnectConfig {
    /// 心跳和 OpenSSH 的 `ServerAliveInterval 15`、`ServerAliveCountMax 3` 一样：
    /// 静默 15 秒发一次，三次都没回应、第四次到点时判定断线（约 1 分钟）。
    /// 心跳走加密通道，不会像 TCP keepalive 那样被中间设备伪造
    pub fn new(host_key: HostKeyCheck) -> Self {
        Self {
            host_key,
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 3,
            handshake_timeout: Duration::from_secs(20),
            auth_timeout: Duration::from_secs(30),
            prompter: None,
            prompt_timeout: Duration::from_secs(120),
            legacy_algorithms: false,
        }
    }

    /// 连接“高级”页的心跳间隔：0 表示不发心跳，超过 [`MAX_KEEPALIVE_SECS`] 的按上限。判断断线的次数不变
    pub fn set_keepalive_secs(&mut self, secs: u32) {
        self.keepalive_interval = (secs > 0).then(|| Duration::from_secs(secs.min(MAX_KEEPALIVE_SECS).into()));
    }

    /// 从服务器最后一次有动静到判定断线大约多久
    fn dead_after(&self) -> Option<Duration> {
        self.keepalive_interval
            .map(|i| i * (self.keepalive_max as u32 + 1))
    }
}

/// `exec` 的结果
#[derive(Debug, Default)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// 远端没给退出码时为 None
    pub exit_code: Option<u32>,
}

impl ExecOutput {
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
}

struct Client {
    host_key: HostKeyCheck,
    /// 指纹没通过时的详情，连接失败后转成 Error::HostKey
    problem: Arc<Mutex<Option<HostKeyProblem>>>,
    fingerprint: Arc<Mutex<Option<String>>>,
    /// 连接断掉的原因，由 russh 在会话结束、关闭各 channel 之前写入
    close_reason: Arc<Mutex<Option<String>>>,
    /// 服务器断开时给的原因（已清理），握手、认证期间断开时附在报错后面
    server_message: Arc<Mutex<Option<String>>>,
    /// 服务器的 SSH 标识行（如 `SSH-2.0-OpenSSH_7.4`，已清理），第一次密钥交换完成时记下
    server_id: Arc<Mutex<Option<String>>>,
    /// 最近一次密钥交换用到的旧算法（[`legacy::used`]）
    legacy: Arc<Mutex<Vec<LegacyAlgorithm>>>,
    dead_after: Option<Duration>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        // 默认不请求证书（Preferred::host_key_certificates 为空），服务器给的是普通公钥；
        // 真给了证书也只按里面的公钥校验，不认证书机构
        let server = server_key.public_key();
        *self.fingerprint.lock().unwrap() = Some(server.fingerprint(HashAlg::Sha256).to_string());
        let HostKeyCheck::KnownHosts { host, port, known_hosts } = &self.host_key else {
            return Ok(true);
        };
        let (host, port, key) = (host.clone(), *port, HostKey::from_public_key(&server));
        let problem = match known_hosts::check(known_hosts, &host, port, &server) {
            known_hosts::Verdict::Trusted => return Ok(true),
            known_hosts::Verdict::Unknown { other_types } => HostKeyProblem::Unknown { host, port, key, other_types },
            known_hosts::Verdict::Changed { recorded } => HostKeyProblem::Changed { host, port, key, recorded },
            known_hosts::Verdict::Revoked => HostKeyProblem::Revoked { host, port, key },
        };
        log::warn!("服务器指纹没通过校验：{problem}");
        *self.problem.lock().unwrap() = Some(problem);
        Ok(false)
    }

    async fn kex_done(
        &mut self,
        _shared_secret: Option<&[u8]>,
        names: &russh::Names,
        session: &mut client::Session,
    ) -> std::result::Result<(), Self::Error> {
        {
            let mut id = self.server_id.lock().unwrap();
            if id.is_none() {
                *id = Some(text::untrusted(&String::from_utf8_lossy(session.remote_sshid()), 200));
            }
        }
        // 每次密钥交换（含连上以后的重新协商）都按这次的结果记
        *self.legacy.lock().unwrap() = legacy::used(names);
        Ok(())
    }

    async fn disconnected(
        &mut self,
        reason: DisconnectReason<Self::Error>,
    ) -> std::result::Result<(), Self::Error> {
        let text = match &reason {
            DisconnectReason::ReceivedDisconnect(info) if info.message.trim().is_empty() => {
                Some("服务器已断开连接".to_string())
            }
            // 断开原因是服务器给的文字，会显示在终端和状态栏上，清掉控制字符
            DisconnectReason::ReceivedDisconnect(info) => {
                let message = text::untrusted(info.message.trim(), 200);
                *self.server_message.lock().unwrap() = Some(message.clone());
                Some(format!("服务器已断开连接：{message}"))
            }
            // 自己调 disconnect() 结束时 russh 也走这里，不算异常
            DisconnectReason::Error(russh::Error::Disconnect) => None,
            DisconnectReason::Error(russh::Error::KeepaliveTimeout) => Some(match self.dead_after {
                Some(d) => format!(
                    "{}未收到服务器响应，可能是网络中断或电脑曾进入睡眠",
                    describe_secs(d.as_secs())
                ),
                None => "服务器未响应心跳，可能是网络中断".to_string(),
            }),
            DisconnectReason::Error(russh::Error::IO(e)) => Some(format!("网络连接中断：{}", text::describe_io(e))),
            DisconnectReason::Error(e) => Some(format!("连接出错：{}", text::describe_ssh(e))),
        };
        if let Some(text) = text {
            log::info!("连接断开：{text:?}");
            *self.close_reason.lock().unwrap() = Some(text);
        }
        Ok(())
    }
}

/// 记录里有这台服务器的钥匙时，让服务器优先出示那些类型（其余顺序照 russh 默认），
/// 免得记的是 RSA、服务器默认先给 Ed25519，被当成没见过的服务器。
/// `legacy` 时先在每一类后面追加旧算法（记录里是 ssh-dss 的，ssh-dss 同样排到前面）
fn preferred_for(check: &HostKeyCheck, legacy: bool) -> Preferred {
    let mut preferred = Preferred::default();
    if legacy {
        legacy::append(&mut preferred);
    }
    if let HostKeyCheck::KnownHosts { host, port, known_hosts } = check {
        let known = known_hosts::known_algorithms(known_hosts, host, *port);
        if !known.is_empty() {
            let is_known = |a: &russh::keys::Algorithm| known.iter().any(|k| known_hosts::same_family(k.clone(), a));
            let (mut first, rest): (Vec<_>, Vec<_>) = preferred.key.iter().cloned().partition(is_known);
            first.extend(rest);
            preferred.key = Cow::Owned(first);
        }
    }
    preferred
}

/// 60 → "约 1 分钟"，45 → "45 秒"
fn describe_secs(secs: u64) -> String {
    if secs >= 60 && secs.is_multiple_of(60) {
        format!("约 {} 分钟", secs / 60)
    } else {
        format!("{secs} 秒")
    }
}

/// 连接过程（握手、认证）中断在哪一步，报错里写明
#[derive(Clone, Copy)]
enum Stage {
    /// `got_banner`：已从服务器收到过字节（SSH 标识），断在协商加密方式；否则断在等 SSH 标识
    Handshake { got_banner: bool },
    Auth,
}

/// 连接是怎么断的
#[derive(Clone, Copy, PartialEq, Eq)]
enum Dropped {
    Closed,
    Reset,
}

/// “连接断了”这类笼统的错误是关闭还是重置；算法对不上、版本信息无效、认证失败等已有专门说明的返回 None。
/// 只在建立连接的过程中用：会话进行中的断线原因走 `close_reason`，文字不变
fn dropped(e: &Error) -> Option<Dropped> {
    use std::io::ErrorKind as K;
    let io_kind = |e: &std::io::Error| match e.kind() {
        K::ConnectionReset => Some(Dropped::Reset),
        K::UnexpectedEof | K::BrokenPipe | K::ConnectionAborted => Some(Dropped::Closed),
        _ => None,
    };
    match e {
        Error::Io(e) | Error::Ssh(russh::Error::IO(e)) => io_kind(e),
        Error::Ssh(russh::Error::Disconnect | russh::Error::HUP | russh::Error::RecvError | russh::Error::SendError) => {
            Some(Dropped::Closed)
        }
        _ => None,
    }
}

/// 带步骤的断开说明。`server_message`：服务器断开时给的原因（已清理），有就附在后面
fn step_error(stage: Stage, how: Dropped, server_message: Option<String>) -> Error {
    let verb = if how == Dropped::Reset { "重置" } else { "关闭" };
    let mut text = match stage {
        Stage::Handshake { got_banner: false } => format!(
            "服务器在发送 SSH 标识前{verb}了连接。此时尚未进行认证，与密码或私钥无关；\
             可能是服务器限制了连接来源或连接数，或该端口不是 SSH 服务"
        ),
        Stage::Handshake { got_banner: true } => {
            format!("协商加密方式时连接被服务器{verb}。此时尚未进行认证，与密码或私钥无关")
        }
        Stage::Auth => format!("认证过程中连接被服务器{verb}，可能是尝试次数过多，或被服务器的安全策略拒绝"),
    };
    if let Some(m) = server_message.filter(|m| !m.is_empty()) {
        text.push_str(&format!("。服务器给出的原因：{m}"));
    }
    Error::Connect(text)
}

/// 一条已登录的 SSH 连接。
pub struct Connection {
    handle: Handle<Client>,
    host_key_fingerprint: Option<String>,
    legacy: Arc<Mutex<Vec<LegacyAlgorithm>>>,
    close_reason: Arc<Mutex<Option<String>>>,
    // SFTP 会话按需打开一次，之后共用
    sftp: tokio::sync::Mutex<Option<Sftp>>,
}

impl Connection {
    /// 在给定的字节流上完成 SSH 握手、指纹校验和认证。
    /// 指纹没通过时在发送密码之前就返回 [`Error::HostKey`]。
    ///
    /// 握手限时 [`ConnectConfig::handshake_timeout`]、认证限时 [`ConnectConfig::auth_timeout`]
    /// （等用户输入验证码的时间另算，见 [`ConnectConfig::prompt_timeout`]）。
    /// 超时、出错或者这个 future 被中途丢掉（取消连接）时，russh 在后台的会话任务一起结束，不残留
    pub async fn connect<S>(stream: S, user: &str, auth: Auth, cfg: &ConnectConfig) -> Result<Self>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (stream, guard) = net::abortable(stream);
        let config = Arc::new(client::Config {
            keepalive_interval: cfg.keepalive_interval,
            keepalive_max: cfg.keepalive_max,
            preferred: preferred_for(&cfg.host_key, cfg.legacy_algorithms),
            ..Default::default()
        });
        let problem = Arc::new(Mutex::new(None));
        let fingerprint = Arc::new(Mutex::new(None));
        let close_reason = Arc::new(Mutex::new(None));
        let server_message = Arc::new(Mutex::new(None));
        let server_id = Arc::new(Mutex::new(None));
        let legacy = Arc::new(Mutex::new(Vec::new()));
        let client = Client {
            host_key: cfg.host_key.clone(),
            problem: problem.clone(),
            fingerprint: fingerprint.clone(),
            close_reason: close_reason.clone(),
            server_message: server_message.clone(),
            server_id: server_id.clone(),
            legacy: legacy.clone(),
            dead_after: cfg.dead_after(),
        };
        let server_said = || server_message.lock().unwrap().take();
        // 握手分两步：等服务器的 SSH 标识（版本行），再协商加密方式（密钥交换，含指纹校验）。
        // 握手失败时看有没有从服务器收到过字节，分清断在哪一步
        let mut handle = match timeout(cfg.handshake_timeout, client::connect_stream(config, stream, client)).await {
            Some(Ok(h)) => h,
            Some(Err(e)) => {
                if let Some(p) = problem.lock().unwrap().take() {
                    return Err(Error::HostKey(Box::new(p)));
                }
                if !cfg.legacy_algorithms
                    && let Some((kind, offered)) = legacy::needed(&e)
                {
                    log::info!("服务器只支持旧算法（{}）：{offered:?}", kind.label());
                    return Err(Error::LegacyAlgorithms { kind, offered });
                }
                let got_banner = guard.received() > 0;
                // russh 的错误文字里可能带着服务器给的内容（算法名之类），清理后再进日志
                log::info!("SSH 握手失败（已收到 {} 字节）：{}", guard.received(), text::untrusted(&e.to_string(), 300));
                let e = Error::from(e);
                return Err(match dropped(&e) {
                    Some(how) => step_error(Stage::Handshake { got_banner }, how, server_said()),
                    None => e,
                });
            }
            None => {
                let secs = cfg.handshake_timeout.as_secs();
                return Err(Error::Connect(if guard.received() == 0 {
                    format!("服务器在 {secs} 秒内未发送 SSH 标识，对方可能不是 SSH 服务，或网络不稳定")
                } else {
                    format!("服务器在 {secs} 秒内未完成加密方式的协商，网络可能不稳定")
                }));
            }
        };
        let server = server_id.lock().unwrap().as_deref().and_then(server_id::Software::parse);
        if let Err(e) = auth::authenticate(&mut handle, user, &auth, cfg, server).await {
            return Err(match dropped(&e) {
                Some(how) => step_error(Stage::Auth, how, server_said()),
                None => e,
            });
        }
        drop(auth);
        guard.disarm();

        let host_key_fingerprint = fingerprint.lock().unwrap().take();
        Ok(Self {
            handle,
            host_key_fingerprint,
            legacy,
            close_reason,
            sftp: tokio::sync::Mutex::new(None),
        })
    }

    /// 服务器公钥的 SHA256 指纹，格式同 `ssh-keygen -l`
    pub fn host_key_fingerprint(&self) -> Option<&str> {
        self.host_key_fingerprint.as_deref()
    }

    /// 最近一次密钥交换用到的旧算法（ECDH 不算），没用到为空（docs/specs/legacy-algorithms.md）
    pub fn legacy_algorithms(&self) -> Vec<LegacyAlgorithm> {
        self.legacy.lock().unwrap().clone()
    }

    /// 打开一个分配了 PTY 的交互式 shell。远端输出通过返回的接收端逐条送出。
    ///
    /// 收到的每条 [`ShellEvent::Data`] 处理完都要用 [`Shell::output_ack`] 回执，
    /// 没回执的输出超过 [`OUTPUT_HIGH_WATER`] 就不再往下读，直到回执或 [`OutputAck::release`]。
    pub async fn open_shell(
        &self,
        term: &str,
        cols: u32,
        rows: u32,
    ) -> Result<(Shell, mpsc::UnboundedReceiver<ShellEvent>)> {
        self.open_shell_with(term, Charset::Utf8, cols, rows).await
    }

    /// 同 [`Self::open_shell`]，服务器用 `charset` 编码（连接“高级”页的字符编码）：输出转成 UTF-8 再送出，
    /// [`Shell::write`] 写进来的 UTF-8 转成 `charset` 再发。回执按送出的（转换后的）字节数算
    pub async fn open_shell_with(
        &self,
        term: &str,
        charset: Charset,
        cols: u32,
        rows: u32,
    ) -> Result<(Shell, mpsc::UnboundedReceiver<ShellEvent>)> {
        let channel = self.handle.channel_open_session().await?;
        channel
            .request_pty(false, term, cols, rows, 0, 0, &[])
            .await?;
        channel.request_shell(false).await?;
        let (mut reader, writer) = channel.split();

        // 接收端不设上限：积压的量由回执控制，最多 OUTPUT_HIGH_WATER 加一条消息
        let (tx, rx) = mpsc::unbounded_channel();
        let ack = OutputAck::default();
        let flow = ack.clone();
        let close_reason = self.close_reason.clone();
        spawn(async move {
            let mut exit_status = None;
            // 按字节流解码：一个字被拆在两块数据里时，前半截留到下一块
            let mut decoder = charset.decoder();
            let send = |bytes: Vec<u8>| {
                if !bytes.is_empty() {
                    flow.sent(bytes.len());
                    let _ = tx.send(ShellEvent::Data(bytes));
                }
            };
            loop {
                tokio::select! {
                    _ = flow.wait_room() => {}
                    // 没人收输出了，不必再读
                    _ = tx.closed() => break,
                }
                let Some(msg) = reader.wait().await else { break };
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        send(decoder.decode(&data).into_owned());
                    }
                    ChannelMsg::ExitStatus { exit_status: code } => exit_status = Some(code),
                    _ => {}
                }
            }
            send(decoder.finish());
            // 连接断掉时 russh 先记下原因再关 channel，走到这里原因已经在了
            let reason = close_reason.lock().unwrap().clone();
            let _ = tx.send(ShellEvent::Exit { code: exit_status, reason });
        });

        Ok((Shell { writer, ack, charset }, rx))
    }

    /// 执行一条命令（不分配 PTY），等它结束后返回全部输出和退出码。命令交给登录 shell 解析，
    /// 拼的时候要按登录 shell 的规矩（服务器上的文件名之类不要拼进来，用 [`remote_cmd`]）
    pub async fn exec(&self, cmd: &str) -> Result<ExecOutput> {
        self.run(cmd, &[], None).await
    }

    /// 同 [`Self::exec`]，超过 `limit` 还没结束就关掉 channel、报 [`Error::Timeout`]。
    /// 命令在服务器上可能还卡着（比如 `df` 碰上挂死的 NFS），调用方别马上重试
    pub async fn exec_timeout(&self, cmd: &str, limit: Duration) -> Result<ExecOutput> {
        self.run(cmd, &[], Some(limit)).await
    }

    /// 执行一段 POSIX sh 脚本：exec 只发 `sh -s`，脚本从标准输入喂进去，不经过登录 shell 解析（见 [`remote_cmd`]）
    pub async fn run_script(&self, script: &str) -> Result<ExecOutput> {
        self.run(remote_cmd::LAUNCH, script.as_bytes(), None).await
    }

    /// 执行一条命令（不分配 PTY），标准输入喂 `input`（写完关掉），标准输出按到达的顺序一块一块交给 `on_stdout`，
    /// 不等命令结束（高性能模式的自动安装要边跑边报进度）。标准错误只留最前面 [`STREAM_STDERR_KEEP`] 字节。
    /// 返回退出码和标准错误。不设时限：调用方自己限时，要放弃时丢掉这个 future 并断开连接
    pub async fn exec_streaming(
        &self,
        cmd: &str,
        input: &[u8],
        mut on_stdout: impl FnMut(&[u8]) + Send,
    ) -> Result<(Option<u32>, Vec<u8>)> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, cmd).await?;
        if !input.is_empty() {
            channel.data(input).await?;
        }
        channel.eof().await?;
        let mut code = None;
        let mut stderr = Vec::new();
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => on_stdout(&data),
                ChannelMsg::ExtendedData { data, .. } => {
                    let room = STREAM_STDERR_KEEP.saturating_sub(stderr.len());
                    stderr.extend_from_slice(&data[..data.len().min(room)]);
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                _ => {}
            }
        }
        Ok((code, stderr))
    }

    async fn run(&self, cmd: &str, input: &[u8], limit: Option<Duration>) -> Result<ExecOutput> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.exec(true, cmd).await?;
        if !input.is_empty() {
            channel.data(input).await?;
        }
        // 写完就关掉标准输入，免得 cat 之类的命令一直等
        channel.eof().await?;

        let collect = async {
            let mut out = ExecOutput::default();
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => out.stdout.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } => out.stderr.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => out.exit_code = Some(exit_status),
                    _ => {}
                }
            }
            out
        };
        let Some(limit) = limit else { return Ok(collect.await) };
        match timeout(limit, collect).await {
            Some(out) => Ok(out),
            None => {
                let _ = channel.close().await;
                Err(Error::Timeout(format!("命令在 {} 秒内未执行完，已放弃", limit.as_secs())))
            }
        }
    }

    /// 快速删除：一条 `rm -rf` 删掉 paths（绝对路径）。脚本怎么拼、怎么防注入见 `remote_cmd`
    pub async fn remove_fast(&self, paths: &[String]) -> Result<()> {
        let out = self.run_script(&remote_cmd::rm_rf(paths)?).await?;
        if out.exit_code == Some(0) {
            return Ok(());
        }
        Err(Error::Sftp(format!("删除失败：{}", remote_cmd::failure_reason(&out.stderr, out.exit_code))))
    }

    /// 复制：服务器上用 `cp -R -P -p` 把每一对的源复制成目标（目标是复制出来的那一项自己的路径）。
    /// 目标已存在就停下报错，不覆盖；一项失败后面的不再复制，报错里写明是哪一项。脚本见 `remote_cmd::copy`
    pub async fn copy(&self, pairs: &[(String, String)]) -> Result<()> {
        let out = self.run_script(&remote_cmd::copy(pairs)?).await?;
        if out.exit_code == Some(0) {
            return Ok(());
        }
        let reason = remote_cmd::copy_failure(&out.stderr, out.exit_code);
        let reached = remote_cmd::copy_reached(&out.stdout_lossy());
        let name = reached.checked_sub(1).and_then(|i| pairs.get(i)).and_then(|(from, _)| from.trim_end_matches('/').rsplit('/').next());
        Err(Error::Sftp(match name {
            Some(name) => format!("复制「{}」失败：{reason}", untrusted(name, 200)),
            None => format!("复制失败：{reason}"),
        }))
    }

    /// 打包传输的第一步：把 dir 里的 names 在服务器上打成 .tar.gz，返回临时包的路径。
    /// 只有登录用户自己能读；下载完由调用方删掉。路径从标准输出里带标记的那一行取，
    /// 登录脚本往标准输出打印的文字不影响
    pub async fn pack(&self, dir: &str, names: &[String]) -> Result<String> {
        let out = self.run_script(&remote_cmd::pack(dir, names)?).await?;
        let failed = || Error::Sftp(format!("服务器上无法打包：{}", remote_cmd::failure_reason(&out.stderr, out.exit_code)));
        match remote_cmd::parse_pack_output(&out.stdout_lossy()) {
            Some(path) if out.exit_code == Some(0) => Ok(path),
            Some(path) => {
                // 打出了包但退出码不对（罕见），包不能用，删掉
                if let Ok(script) = remote_cmd::rm_rf(std::slice::from_ref(&path)) {
                    let _ = self.run_script(&script).await;
                }
                Err(failed())
            }
            None if out.exit_code == Some(0) => Err(Error::Sftp("服务器上无法打包：未返回压缩包的路径".into())),
            None => Err(failed()),
        }
    }

    /// SFTP 会话。第一次调用时打开，之后返回同一个；发现它已经断了（sftp-server 被杀、
    /// 服务器关了这个 channel）就重新打开一个
    pub async fn sftp(&self) -> Result<Sftp> {
        let mut guard = self.sftp.lock().await;
        if let Some(sftp) = guard.as_ref() {
            if !sftp.is_closed() {
                return Ok(sftp.clone());
            }
            log::info!("SFTP 会话已断开，重新打开");
            *guard = None;
        }
        let sftp = Sftp::open(&self.handle).await?;
        *guard = Some(sftp.clone());
        Ok(sftp)
    }

    /// 往返延迟（毫秒）：从发出"打开 channel"请求到收到服务器确认的时间。
    /// 这是一次完整的加密信道请求-应答，包含网络往返和 sshd 的处理时间；
    /// 不需要服务器配合，也不受登录 shell 影响。测完立即关掉这个 channel。
    pub async fn ping(&self) -> Result<f64> {
        let start = now();
        let channel = self.handle.channel_open_session().await?;
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        let _ = channel.close().await;
        Ok(elapsed)
    }

    /// 开始周期采样服务器状态，`detail` 是一开始就顺带多取哪些数据，见 [`monitor::watch`]。
    pub fn watch_monitor(
        self: &Arc<Self>,
        interval: std::time::Duration,
        detail: MonitorDetail,
    ) -> (MonitorHandle, mpsc::UnboundedReceiver<MonitorSnapshot>) {
        monitor::watch(self.clone(), interval, detail)
    }

    /// 取一次系统信息（发行版、内核、CPU 型号这些不怎么变的），见 [`monitor::system_info`]。
    pub async fn system_info(&self) -> Result<SystemInfo> {
        monitor::system_info(self).await
    }

    /// 断开连接。所有 channel 随之关闭，shell 会收到 `Exit`。
    pub async fn disconnect(&self) -> Result<()> {
        self.handle
            .disconnect(Disconnect::ByApplication, "", "en")
            .await?;
        Ok(())
    }
}

/// 一个交互式 shell 的写入端；输出从 [`Connection::open_shell`] 返回的接收端读。
pub struct Shell {
    writer: ChannelWriteHalf<Msg>,
    ack: OutputAck,
    charset: Charset,
}

impl Shell {
    /// 回执输出用的句柄，见 [`OutputAck`]
    pub fn output_ack(&self) -> OutputAck {
        self.ack.clone()
    }

    /// 写一段输入。服务器不是 UTF-8 时，`data` 要是一段完整的 UTF-8 文字（见 [`Charset::encode_input`]）
    pub async fn write(&self, data: &[u8]) -> Result<()> {
        self.writer.data(&*self.charset.encode_input(data)).await?;
        Ok(())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.writer.window_change(cols, rows, 0, 0).await?;
        Ok(())
    }

    /// 关闭这个 shell 的 channel（连接保留）。
    pub async fn close(&self) -> Result<()> {
        self.writer.close().await?;
        Ok(())
    }
}

/// `fut` 在 `d` 之内没完成就放弃它，返回 None。计时按平台走 tokio 或浏览器的定时器，网页端（ssh-wasm）也用它
pub async fn timeout<F: Future>(d: Duration, fut: F) -> Option<F::Output> {
    tokio::select! {
        r = fut => Some(r),
        _ = sleep(d) => None,
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn spawn<F: Future<Output = ()> + Send + 'static>(fut: F) {
    tokio::spawn(fut);
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn spawn<F: Future<Output = ()> + 'static>(fut: F) {
    wasm_bindgen_futures::spawn_local(fut);
}

/// 在 Drop 里起收尾任务（删服务器上的临时文件这类）用。原生平台上当前线程不在 tokio 运行时里时
/// （程序正在退出）不起：没有运行时时 tokio 起任务会 panic，Drop 里 panic 会让整个程序中止
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn spawn_cleanup<F: Future<Output = ()> + Send + 'static>(fut: F) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        drop(runtime.spawn(fut));
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn spawn_cleanup<F: Future<Output = ()> + 'static>(fut: F) {
    spawn(fut);
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use std::time::Instant;
#[cfg(target_arch = "wasm32")]
pub(crate) use web_time::Instant;

pub(crate) fn now() -> Instant {
    Instant::now()
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn sleep(d: std::time::Duration) {
    tokio::time::sleep(d).await
}

#[cfg(target_arch = "wasm32")]
pub(crate) async fn sleep(d: std::time::Duration) {
    futures_timer::Delay::new(d).await
}
