//! 高性能模式在 EverShell 这边的后台逻辑（docs/specs/high-performance-v2.md「EverShell 这边」）：
//! 对一条远程桌面连接「探测那台电脑上的高性能组件（我们自己的被控端）→ 用 Windows 账户登记 → 保存 → 按地址连接」。
//!
//! - **探测**（[`probe`]，命令 `stream_probe`）：QUIC 连被控端端口上的登记 ALPN（只握手、不开流、不碰密码，被控端不算一次
//!   登记失败），同时用 TCP 试这条连接的远程桌面端口，分出「有被控端」「端口上是别的程序」「主机可达但没有回应」「主机不可达」。
//!   拿不到被控端的程序版本：版本只在登记成功后的 `ServerFinish` 里，要先验证账户（不为此改协议）。
//! - **登记**（[`enroll`]，命令 `stream_enroll`）：用 Windows 用户名、密码（hp-enroll 的 NTLM，密码不离开本机）换来被控端的
//!   公钥、中继证书指纹、固定控制码，生成凭据（[`Credential`]，界面存进保险箱）。失败给结构化的种类（[`EnrollKind`]），
//!   不带对方的原文。密码不进日志、不进错误，用完清零。
//! - **连接**（[`HostHub::connect`]，经 `stream_connect`）：地址取连接的主机、端口和其余参数取凭据，连被控端的内嵌中继
//!   （只认凭据里的指纹）和被控端（只认凭据里的公钥）；对方暂时不在线时等一小段（`connect_when_online`）。
//! - **撤销本机这一侧**：界面删掉保险箱里的凭据即可，这里没有命令。被控端那一侧的撤销（从已配对列表删掉本机公钥、踢掉会话）
//!   是被控端的事（`hp_host::HostCore::revoke`，托盘或命令行的入口在被控端做）；被撤销后连接得到 [`Reason::Revoked`]。
//!
//! 身份私钥每条连接一把（存在这条连接的凭据里），理由见 docs/handbook/data.md「高性能模式的凭据」。

pub mod credential;
/// 经远程桌面做事用的虚拟盘和「运行」窗口
pub mod drive;
/// 从标准模式切过来时不用再输密码：把远程桌面的会话交回那台电脑的屏幕
pub mod handover;
/// 安装包（随应用附带的资源）、「获取安装包」、经远程桌面安装、更新、卸载
pub mod installer;
/// 控制通道：连着时查、改那台电脑显示器的缩放和分辨率；撤销本机的授权
pub mod remote;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use airhand_ctl::{Controller, EnrollFailure, EnrollRequest, Identity, Options, Problem, RelayConfig, ResumeToken, Target, VersionCheck};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};
use tokio::sync::Notify;
use zeroize::Zeroize;

pub use credential::Credential;

use super::manager::StreamManager;
use super::session::{Reason, StreamError, Versions};

/// 被控端的默认端口（安装包装的就是它）
pub const DEFAULT_PORT: u16 = airhand_ctl::DEFAULT_PORT;
/// 本机（EverShell）的程序版本：被控端和 EverShell 一起发版，版本号相同（docs/specs/high-performance-v2.md「版本」）
pub const OUR_VERSION: &str = env!("CARGO_PKG_VERSION");
/// 探测最多多久（QUIC 握手；被控端在线时一般几十毫秒）
pub const PROBE_WAIT: Duration = Duration::from_secs(6);
/// 探测时试远程桌面端口最多多久
const REACH_WAIT: Duration = Duration::from_secs(4);
/// 整个登记最多多久（被控端自己 30 秒超时）
pub const ENROLL_WAIT: Duration = Duration::from_secs(30);
/// 等被控端的内嵌中继连上最多多久
const RELAY_WAIT: Duration = Duration::from_secs(10);
/// 被控端暂时不在线（会话进程在重启、刚开机）时最多等多久
pub const ONLINE_WAIT: Duration = Duration::from_secs(10);
/// 一次连接被控端最多多久（含等上线、端到端握手）
const CONNECT_WAIT: Duration = Duration::from_secs(25);
/// 用户名、域最长多少字节（同 hp-enroll）
const NAME_MAX: usize = 256;
/// 密码最长多少字节（Windows 的上限是 256 个字符）
const PASSWORD_MAX: usize = 1024;
/// 缓存的中继连接最多几条（超过时丢掉没在用的）
const CONTROLLERS_MAX: usize = 8;
/// 告诉被控端的本机名字最多几个字符（同 hp-enroll 的 MAX_DEVICE_NAME）
const DEVICE_MAX: usize = 64;
/// 取消比请求先到时记下的编号，最多留几个
const EARLY_CANCELS: usize = 64;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------------------------------------------------------------- 探测

/// 界面的 `StreamHostProbe`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProbeState {
    /// 有我们的被控端
    Present,
    /// 端口上有程序回应，但不是我们的被控端（airhand 原版、旧版被控端或别的程序）：对方不支持
    Other,
    /// 主机可达（远程桌面端口有回应），被控端端口没有回应：没装、服务没运行，或防火墙没放行，分不出是哪一种
    Absent,
    /// 两个端口都没有回应：主机不可达（没开机、地址不对、网络不通）
    Unreachable,
}

/// 远程桌面端口通不通：连上或被拒绝（对方回了 RST）都说明主机可达
async fn reachable(host: &str, port: u16, wait: Duration) -> bool {
    match tokio::time::timeout(wait, tokio::net::TcpStream::connect((host, port))).await {
        Ok(Ok(_)) => true,
        Ok(Err(e)) => e.kind() == std::io::ErrorKind::ConnectionRefused,
        Err(_) => false,
    }
}

/// 去掉 IPv6 地址的方括号和首尾空白
fn bare_host(host: &str) -> &str {
    let h = host.trim();
    h.strip_prefix('[').and_then(|r| r.strip_suffix(']')).unwrap_or(h)
}

/// 看这台主机上有没有我们的被控端。`reach_port` 是这条连接的远程桌面端口，用来分「主机可达」和「主机不可达」
pub async fn probe(host: &str, port: u16, reach_port: u16, wait: Duration) -> ProbeState {
    let host = bare_host(host);
    let (quic, reach) = tokio::join!(airhand_ctl::probe(host, port, wait), reachable(host, reach_port, REACH_WAIT.min(wait)));
    match quic {
        Ok(airhand_ctl::Probe::Present) => ProbeState::Present,
        Ok(airhand_ctl::Probe::Other) => ProbeState::Other,
        _ if reach => ProbeState::Absent,
        _ => ProbeState::Unreachable,
    }
}

// ---------------------------------------------------------------- 登记

/// stream_enroll 的参数（界面的 `StreamEnrollRequest`）。密码在丢掉时清零，Debug 不打印
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollArgs {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub domain: String,
    pub password: String,
}

impl Drop for EnrollArgs {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

impl fmt::Debug for EnrollArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnrollArgs").field("port", &self.port).finish_non_exhaustive()
    }
}

/// 登记失败的种类（界面的 `StreamEnrollFailure`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EnrollKind {
    /// 用户名或密码不正确（被控端有意不细分这两种，不泄露账户是否存在）
    Denied,
    /// 密码正确，但账户不允许远程登录（不在管理员组、「远程桌面用户」组）
    NotAllowed,
    /// 已授权的设备已达上限（被控端最多 32 台）。登记协议细分出这一种之前，被控端报的是 `Unavailable`
    Full,
    /// 尝试过于频繁，附还要等多少秒
    RateLimited,
    /// 对方不支持用 Windows 账户登记（端口上不是我们的被控端，或旧版被控端）
    NotSupported,
    /// 版本不一致，附双方版本（对方的可能不知道）
    Mismatch,
    /// 无法连接（解析不了地址、连不上）
    Unreachable,
    Timeout,
    /// 对方暂时无法完成登记（已配对的主控端满了、对方禁用了 NTLM、存不下）
    Unavailable,
    /// 对方证明不了身份：可能有中间人
    Unverified,
    Cancelled,
    Other,
}

/// stream_enroll 的错误（界面还原成 `StreamEnrollError`）。不带对方的原文
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollError {
    pub kind: EnrollKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub versions: Option<Versions>,
}

impl EnrollError {
    pub fn new(kind: EnrollKind) -> Self {
        Self { kind, retry_after_secs: None, versions: None }
    }

    fn mismatch(host: Option<String>) -> Self {
        Self { versions: Some(Versions { host, ours: OUR_VERSION.into() }), ..Self::new(EnrollKind::Mismatch) }
    }
}

/// airhand-ctl 的登记失败换成界面的种类。只记种类，不带原文（原文里可能有地址）
pub fn enroll_error(e: &EnrollFailure) -> EnrollError {
    match e {
        EnrollFailure::Denied => EnrollError::new(EnrollKind::Denied),
        EnrollFailure::NotAllowed => EnrollError::new(EnrollKind::NotAllowed),
        EnrollFailure::Full => EnrollError::new(EnrollKind::Full),
        EnrollFailure::RateLimited { retry_after } => {
            // 至少 1 秒，向上取整
            let secs = retry_after.as_secs() + u64::from(retry_after.subsec_nanos() > 0);
            EnrollError { retry_after_secs: Some(secs.max(1)), ..EnrollError::new(EnrollKind::RateLimited) }
        }
        EnrollFailure::NotSupported => EnrollError::new(EnrollKind::NotSupported),
        EnrollFailure::VersionMismatch { .. } => EnrollError::mismatch(None),
        EnrollFailure::Unreachable(_) | EnrollFailure::Interrupted => EnrollError::new(EnrollKind::Unreachable),
        EnrollFailure::Timeout => EnrollError::new(EnrollKind::Timeout),
        EnrollFailure::Unavailable => EnrollError::new(EnrollKind::Unavailable),
        EnrollFailure::PeerNotVerified => EnrollError::new(EnrollKind::Unverified),
        EnrollFailure::Protocol | EnrollFailure::Local | EnrollFailure::InvalidInput(_) => EnrollError::new(EnrollKind::Other),
    }
}

/// 名字类参数：去首尾空白后 1～256 字节，没有控制字符
fn clean_name(s: &str, allow_empty: bool) -> Option<&str> {
    let t = s.trim();
    let ok = t.len() <= NAME_MAX && !t.chars().any(char::is_control) && (allow_empty || !t.is_empty());
    ok.then_some(t)
}

/// 告诉被控端的本机名字（被控端的已配对列表里显示，撤销时按它认）：1～64 个字符，没有控制字符
pub fn device_label(name: &str) -> String {
    let n: String = name.chars().filter(|c| !c.is_control()).take(DEVICE_MAX).collect();
    let n = n.trim();
    if n.is_empty() { "EverShell".into() } else { n.to_string() }
}

/// 登记一次。`existing` 是这条连接现有的凭据原文：读得出来时沿用它的身份私钥（重新验证、换密码后不在被控端那边多出一条），
/// 否则（没有、旧做法留下的、坏了）生成新的。`now_ms` 是登记时间。成功时返回新的凭据（调用方存进保险箱）
pub async fn enroll(args: &EnrollArgs, existing: Option<&str>, device: &str, now_ms: u64) -> Result<Credential, EnrollError> {
    let (Some(host), Some(user), Some(domain)) = (clean_name(bare_host(&args.host), false), clean_name(&args.user, false), clean_name(&args.domain, true)) else {
        return Err(EnrollError::new(EnrollKind::Other));
    };
    if args.port == 0 {
        return Err(EnrollError::new(EnrollKind::Other));
    }
    // 不拿空密码去试：Windows 会记一次失败（主控端本来也不发空密码）
    if args.password.is_empty() || args.password.len() > PASSWORD_MAX {
        return Err(EnrollError::new(EnrollKind::Denied));
    }
    let identity = match existing.and_then(Credential::parse) {
        Some(c) => Identity::from_private_hex(&c.identity).map_err(|_| EnrollError::new(EnrollKind::Other))?,
        None => Identity::generate(),
    };
    let req = EnrollRequest {
        host,
        port: args.port,
        username: user,
        domain: (!domain.is_empty()).then_some(domain),
        password: &args.password,
        identity: &identity,
        device_name: device,
        timeout: ENROLL_WAIT,
    };
    let e = match airhand_ctl::enroll(&req).await {
        Ok(e) => e,
        Err(f) => {
            let err = enroll_error(&f);
            log::info!("高性能模式：登记失败（{:?}）", err.kind);
            return Err(err);
        }
    };
    // 协议（airhand 版本）不同就连不上：报版本不一致，不存凭据（被控端那边已经记下本机公钥，更新后重新登记会替换同一条）
    if let VersionCheck::Incompatible { .. } = e.version_check(OUR_VERSION) {
        log::info!("高性能模式：登记成功但协议版本不一致");
        return Err(EnrollError::mismatch(Some(e.program_version.clone())));
    }
    let account = if domain.is_empty() { user.to_string() } else { format!("{domain}\\{user}") };
    let c = Credential {
        v: credential::VERSION,
        engine: credential::ENGINE.into(),
        identity: identity.private_hex(),
        host_key: e.host_key.clone(),
        relay_fingerprint: e.relay_fingerprint.clone(),
        port: args.port,
        code: e.code.clone(),
        account,
        enrolled_at: now_ms.min(credential::TIME_MAX),
        host_version: e.program_version.clone(),
        airhand_version: e.airhand_version.clone(),
    };
    // 被控端报来的东西（控制码、版本）当不可信输入：存之前按读的规矩核对一遍，不合规矩的不存
    match Credential::parse(&c.to_json()) {
        Some(_) => {
            log::info!("高性能模式：登记成功（被控端版本 {}）", c.host_version);
            Ok(c)
        }
        None => {
            log::info!("高性能模式：登记成功但对方发来的数据不合规，不保存");
            Err(EnrollError::new(EnrollKind::Other))
        }
    }
}

// ---------------------------------------------------------------- 连接

/// 中继的 `主机:端口`（IPv6 加方括号）
pub fn relay_address(host: &str, port: u16) -> Option<String> {
    let h = bare_host(host);
    if h.is_empty() || h.len() > 253 || h.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    Some(if h.contains(':') { format!("[{h}]:{port}") } else { format!("{h}:{port}") })
}

fn versions(host: Option<String>) -> Versions {
    Versions { host, ours: OUR_VERSION.into() }
}

/// 版本不一致（界面的 `StreamError('mismatch')`）
pub fn mismatch_error(host: Option<String>) -> StreamError {
    let mut e = StreamError::new(Reason::Mismatch, "远程计算机上的高性能组件与本机版本不一致，请更新后重试");
    e.versions = Some(versions(host));
    e
}

/// 连接失败换成界面的种类：被拒（不认识本机公钥）是「授权已被撤销」，对方身份变了要重新验证，版本不一致带双方版本
pub fn connect_error(e: &airhand_ctl::Error) -> StreamError {
    use airhand_ctl::Error as E;
    match e {
        E::Problem(Problem::PairingRequired | Problem::PairingUnavailable | Problem::PairingFailed) => {
            StreamError::new(Reason::Revoked, "远程计算机已撤销本机的授权，需要重新验证")
        }
        E::Problem(Problem::HostKeyChanged | Problem::CertMismatch) => {
            StreamError::new(Reason::HostChanged, "远程计算机的身份已改变，需要重新验证")
        }
        // 中继连不上时 airhand-ctl 只交出断开原因的文字：证书指纹不符就是这一句
        E::Problem(Problem::ServerUnreachable { detail }) if *detail == Problem::CertMismatch.to_string() => {
            StreamError::new(Reason::HostChanged, "远程计算机的身份已改变，需要重新验证")
        }
        E::Problem(Problem::PeerIncompatible { .. } | Problem::Incompatible { .. }) => mismatch_error(None),
        E::Timeout
        | E::Problem(
            Problem::ServerUnreachable { .. }
            | Problem::ServerLost { .. }
            | Problem::ServerTimeout
            | Problem::NotConnected
            | Problem::CodeNotFound
            | Problem::HostOffline
            | Problem::InvalidCode,
        ) => StreamError::new(Reason::Unreachable, "无法连接远程计算机上的高性能组件"),
        E::Config(_) => StreamError::other("高性能模式的凭据不正确"),
        E::Problem(Problem::RateLimited) => StreamError::other("尝试过于频繁，请稍后重试"),
        E::Problem(Problem::HostBusy) => StreamError::other("远程计算机的连接数已满"),
        E::Problem(Problem::Kicked) => StreamError::other("远程计算机上的用户已断开所有连接"),
        E::Problem(Problem::CodeChanged) => StreamError::other("远程计算机上的高性能组件已更改设置，需要重新验证"),
        _ => StreamError::other("无法连接远程计算机"),
    }
}

/// 中继连接和重连凭证（按「地址、指纹、本机公钥」分开），本次运行有效
#[derive(Default)]
pub struct HostHub {
    controllers: tokio::sync::Mutex<HashMap<String, Arc<Controller>>>,
    resume: Mutex<HashMap<String, ResumeToken>>,
    jobs: Mutex<Jobs>,
    /// 连上的会话的控制通道（会话号 → 通道）
    remotes: Mutex<HashMap<String, Arc<remote::RemoteControl>>>,
    /// 各台显示器「连接前原来的分辨率」（本次运行里记着）
    natives: remote::Natives,
    /// 正在经它安装、更新、卸载的远程桌面会话（同一条会话同一时间只做一件）
    host_jobs: Mutex<std::collections::HashSet<String>>,
}

/// 区分中继连接、重连凭证、原来的分辨率用的键：地址、中继证书指纹、本机公钥
fn hub_key(address: &str, cred: &Credential, identity: &Identity) -> String {
    format!("{address}|{}|{}", cred.relay_fingerprint.to_ascii_lowercase(), identity.public_hex())
}

impl HostHub {
    async fn controller(&self, key: &str, address: &str, cred: &Credential, identity: &Identity) -> Result<Arc<Controller>, StreamError> {
        let mut map = self.controllers.lock().await;
        if let Some(c) = map.get(key) {
            return Ok(c.clone());
        }
        if map.len() >= CONTROLLERS_MAX {
            map.retain(|_, c| Arc::strong_count(c) > 1);
        }
        let relay = RelayConfig { address: address.to_string(), fingerprint: cred.relay_fingerprint.clone(), name: "EverShell".into() };
        let c = Arc::new(Controller::start(&relay, identity, tokio::runtime::Handle::current()).map_err(|e| connect_error(&e))?);
        map.insert(key.to_string(), c.clone());
        Ok(c)
    }

    async fn forget(&self, key: &str) {
        self.controllers.lock().await.remove(key);
        lock(&self.resume).remove(key);
    }

    /// 按凭据连 `host`（连接里的主机地址）上的被控端。对方暂时不在线时等最多 [`ONLINE_WAIT`]
    pub async fn connect(&self, host: &str, cred: &Credential, options: &Options) -> Result<airhand_ctl::Session, StreamError> {
        // 登记时记下的协议版本和本机不同：连了也是「版本不一致」，不白连
        if cred.airhand_version != airhand_ctl::AIRHAND_VERSION {
            return Err(mismatch_error(Some(cred.host_version.clone())));
        }
        let address = relay_address(host, cred.port).ok_or_else(|| StreamError::other("远程计算机的地址不正确"))?;
        let identity = Identity::from_private_hex(&cred.identity).map_err(|_| StreamError::other("高性能模式的凭据已损坏"))?;
        let key = hub_key(&address, cred, &identity);
        let controller = self.controller(&key, &address, cred, &identity).await?;
        if let Err(e) = controller.wait_connected(RELAY_WAIT).await {
            // 下次重新连中继（对方可能换了证书、重启了服务）
            drop(controller);
            self.forget(&key).await;
            log::info!("高性能模式：连不上被控端的中继（{}）", super::airhand::error_kind(&e));
            return Err(connect_error(&e));
        }
        let mut target = Target { code: cred.code.clone(), host_key: Some(cred.host_key.clone()), pairing: None, resume: lock(&self.resume).get(&key).copied() };
        for _ in 0..2 {
            let result = match tokio::time::timeout(CONNECT_WAIT, controller.connect_when_online(&target, options, ONLINE_WAIT)).await {
                Ok(r) => r,
                Err(_) => return Err(StreamError::new(Reason::Unreachable, "连接远程计算机超时")),
            };
            match result {
                Ok(s) => {
                    lock(&self.resume).insert(key, s.info().resume);
                    return Ok(s);
                }
                // 重连凭证作废了（对方重启过中继）：不带它再连一次
                Err(airhand_ctl::Error::Problem(Problem::Kicked)) if target.resume.is_some() => {
                    log::info!("高性能模式：重连凭证已作废，不带凭证重新连接");
                    lock(&self.resume).remove(&key);
                    target.resume = None;
                }
                Err(e) => {
                    log::info!("高性能模式：连接失败（{}）", super::airhand::error_kind(&e));
                    return Err(connect_error(&e));
                }
            }
        }
        Err(StreamError::other("无法连接远程计算机"))
    }
}

impl HostHub {
    /// 给一条刚连上的会话（会话号 `id`）挂上控制通道（第一次用时才连）
    pub fn attach_remote(&self, id: &str, host: &str, cred: &Credential) -> Option<Arc<remote::RemoteControl>> {
        let address = relay_address(host, cred.port)?;
        let identity = Identity::from_private_hex(&cred.identity).ok()?;
        let r = Arc::new(remote::RemoteControl::new(host, cred, hub_key(&address, cred, &identity), self.natives.clone()));
        lock(&self.remotes).insert(id.to_string(), r.clone());
        Some(r)
    }

    pub fn remote(&self, id: &str) -> Option<Arc<remote::RemoteControl>> {
        lock(&self.remotes).get(id).cloned()
    }

    /// 会话结束：拿掉并关掉它的控制通道
    pub fn detach_remote(&self, id: &str) {
        if let Some(r) = lock(&self.remotes).remove(id) {
            tauri::async_runtime::spawn(async move { r.close().await });
        }
    }

    /// 撤销授权以后：忘掉这份凭据的中继连接和重连凭证
    pub async fn forget_credential(&self, host: &str, cred: &Credential) {
        if let (Some(address), Ok(identity)) = (relay_address(host, cred.port), Identity::from_private_hex(&cred.identity)) {
            self.forget(&hub_key(&address, cred, &identity)).await;
        }
    }

    /// 占住一条远程桌面会话做安装类的事；已经有一件在做时返回 None
    pub fn claim_host_job(&self, rdp_id: &str) -> Option<HostJobGuard<'_>> {
        lock(&self.host_jobs).insert(rdp_id.to_string()).then(|| HostJobGuard { hub: self, id: rdp_id.to_string() })
    }
}

/// 安装类的事做完放开那条远程桌面会话
pub struct HostJobGuard<'a> {
    hub: &'a HostHub,
    id: String,
}

impl Drop for HostJobGuard<'_> {
    fn drop(&mut self) {
        lock(&self.hub.host_jobs).remove(&self.id);
    }
}

// ---------------------------------------------------------------- 取消

#[derive(Default)]
struct Cancel {
    flag: AtomicBool,
    notify: Notify,
}

impl Cancel {
    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.flag.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

/// 一件事的取消信号（安装类的事用）
#[derive(Clone)]
pub struct JobCancel(Arc<Cancel>);

impl JobCancel {
    pub fn new() -> Self {
        Self(Arc::new(Cancel::default()))
    }

    pub fn cancel(&self) {
        self.0.cancel();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.flag.load(Ordering::SeqCst)
    }

    pub async fn wait(&self) {
        self.0.wait().await;
    }
}

impl Default for JobCancel {
    fn default() -> Self {
        Self::new()
    }
}

/// 正在进行的探测、登记（编号 → 取消），和比请求先到的取消
#[derive(Default)]
struct Jobs {
    running: HashMap<String, Arc<Cancel>>,
    early: VecDeque<String>,
}

/// 取消一件事的登记：拿掉编号（丢掉时）
pub struct JobGuard<'a> {
    hub: &'a HostHub,
    id: Option<String>,
}

impl Drop for JobGuard<'_> {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            lock(&self.hub.jobs).running.remove(id);
        }
    }
}

impl HostHub {
    /// 开始一件可以取消的事；取消已经先到时返回 None
    fn begin(&self, id: Option<String>) -> Option<(Arc<Cancel>, JobGuard<'_>)> {
        let cancel = Arc::new(Cancel::default());
        if let Some(id) = &id {
            let mut jobs = lock(&self.jobs);
            if let Some(i) = jobs.early.iter().position(|x| x == id) {
                jobs.early.remove(i);
                return None;
            }
            jobs.running.insert(id.clone(), cancel.clone());
        }
        Some((cancel, JobGuard { hub: self, id }))
    }

    /// 取消带这个编号的探测或登记（可能比请求先到，会记下）
    pub fn cancel_job(&self, id: &str) {
        let mut jobs = lock(&self.jobs);
        match jobs.running.get(id) {
            Some(c) => c.cancel(),
            None => {
                jobs.early.push_back(id.to_string());
                while jobs.early.len() > EARLY_CANCELS {
                    jobs.early.pop_front();
                }
            }
        }
    }

    /// 开始一件可以取消的事（安装类的事用）：取消已经先到时返回 None
    pub(crate) fn begin_job(&self, id: Option<String>) -> Option<(JobCancel, JobGuard<'_>)> {
        self.begin(id).map(|(c, g)| (JobCancel(c), g))
    }

    /// 可以取消地探测
    pub async fn probe(&self, host: &str, port: u16, reach_port: u16, job: Option<String>) -> Option<ProbeState> {
        let (cancel, _guard) = self.begin(job)?;
        tokio::select! {
            s = probe(host, port, reach_port, PROBE_WAIT) => Some(s),
            () = cancel.wait() => None,
        }
    }

    /// 可以取消地登记
    pub async fn enroll(&self, args: &EnrollArgs, existing: Option<&str>, device: &str, now_ms: u64, job: Option<String>) -> Result<Credential, EnrollError> {
        let Some((cancel, _guard)) = self.begin(job) else {
            return Err(EnrollError::new(EnrollKind::Cancelled));
        };
        tokio::select! {
            r = enroll(args, existing, device, now_ms) => r,
            () = cancel.wait() => Err(EnrollError::new(EnrollKind::Cancelled)),
        }
    }
}

// ---------------------------------------------------------------- Tauri 命令

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == crate::windows::MAIN { Ok(()) } else { Err("高性能模式仅在主窗口中可用".into()) }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis().min(u128::from(u64::MAX)) as u64)
}

/// 探测这台主机上有没有我们的被控端（界面的 `StreamPlatform.probeHost`）。`port` 是被控端端口，`reach_port` 是这条连接的
/// 远程桌面端口；`probe_id` 有值时可以用 [`stream_probe_cancel`] 取消（取消时返回错误「已取消」）
#[tauri::command]
pub async fn stream_probe(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    host: String,
    port: u16,
    reach_port: u16,
    probe_id: Option<String>,
) -> Result<ProbeState, String> {
    main_only(&window)?;
    if port == 0 || reach_port == 0 || relay_address(&host, port).is_none() {
        return Err("地址或端口不正确".into());
    }
    manager.host().probe(&host, port, reach_port, probe_id).await.ok_or_else(|| "已取消".to_string())
}

#[tauri::command]
pub fn stream_probe_cancel(manager: State<'_, StreamManager>, probe_id: String) {
    manager.host().cancel_job(&probe_id);
}

/// 用 Windows 账户登记（界面的 `StreamPlatform.enroll`）。成功时返回新的凭据原文，界面存进保险箱；
/// `existing` 是这条连接现有的凭据（读得出来时沿用身份私钥）。`enroll_id` 有值时可以用 [`stream_enroll_cancel`] 取消
#[tauri::command]
pub async fn stream_enroll(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    request: EnrollArgs,
    existing: Option<String>,
    enroll_id: Option<String>,
) -> Result<String, EnrollError> {
    main_only(&window).map_err(|_| EnrollError::new(EnrollKind::Other))?;
    let device = tokio::task::spawn_blocking(crate::sync::device_name).await.unwrap_or_default();
    let device = device_label(&device);
    let c = manager.host().enroll(&request, existing.as_deref(), &device, now_ms(), enroll_id).await?;
    Ok(c.to_json())
}

#[tauri::command]
pub fn stream_enroll_cancel(manager: State<'_, StreamManager>, enroll_id: String) {
    manager.host().cancel_job(&enroll_id);
}

/// 那台电脑显示器现在的缩放、分辨率（界面的 `StreamSession.remoteDisplay`）
#[tauri::command]
pub async fn stream_remote_display(window: WebviewWindow, manager: State<'_, StreamManager>, id: String) -> Result<remote::RemoteDisplay, String> {
    main_only(&window)?;
    let r = manager.remote_for(&id, window.label())?;
    r.remote_display().await
}

/// 连接期间临时改那台电脑显示器的缩放、分辨率（界面的 `StreamSession.setRemoteDisplay`），兑现改完的现状
#[tauri::command]
pub async fn stream_set_remote_display(
    window: WebviewWindow,
    manager: State<'_, StreamManager>,
    id: String,
    change: remote::RemoteDisplayChange,
) -> Result<remote::RemoteDisplay, String> {
    main_only(&window)?;
    let r = manager.remote_for(&id, window.label())?;
    r.set_remote_display(&change).await
}

/// 请那台电脑撤销本机的授权（界面的 `StreamPlatform.revokeSelf`）。凭据读不出来、连不上、对方回绝时报错；
/// 本机的凭据由界面删
#[tauri::command]
pub async fn stream_revoke_self(window: WebviewWindow, manager: State<'_, StreamManager>, host: String, credential: String) -> Result<(), String> {
    main_only(&window)?;
    let Some(cred) = Credential::parse(&credential) else {
        return Err("该连接没有高性能组件的授权".into());
    };
    let r = remote::revoke_self(&host, &cred).await;
    // 不管那边删没删，本机都不再用这份凭据的中继连接和重连凭证
    manager.host().forget_credential(&host, &cred).await;
    r
}
