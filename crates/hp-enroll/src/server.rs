//! 被控端一侧：处理一条登记连接。
//!
//! 验证交给 [`Authenticator`]（Windows 上是系统的 SSPI，测试里是 sspi 的 NTLM 服务端一侧加内存账户表），
//! 这里只管顺序、限速、超时、钥匙和记录。对方发来的一切当不可信输入；出错时只回一个不分细节的错误码。

use std::net::IpAddr;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};
use zeroize::Zeroizing;

use crate::crypto::{
    BINDING_LEN, ClientRecord, Direction, HostRecord, KEY_LEN, Keys, random_nonce, transcript_hash,
};
use crate::limiter::RateLimiter;
use crate::wire::{ErrorCode, Message, VERSION, WireError, read_message, write_message};

/// 被控端一侧的身份验证。一次连接一个实例，按顺序喂对方的令牌：
/// 第一次（NTLM 的 NEGOTIATE）必须返回 [`Step::Continue`]（CHALLENGE），
/// 第二次（AUTHENTICATE）必须返回 [`Step::Done`]，否则按失败处理。
///
/// 实现要自己判断账户是否允许登记（管理员组、「远程桌面用户」组；拒绝来宾、匿名、空密码），
/// 不允许时返回 [`AuthFailure::NotAllowed`]。方法是同步的，服务端放在阻塞线程里调用
/// （Windows 验证域账户时可能要等域控制器）。
pub trait Authenticator: Send + 'static {
    fn step(&mut self, input: &[u8]) -> Result<Step, AuthFailure>;
}

pub enum Step {
    /// 回给对方的令牌
    Continue(Vec<u8>),
    /// 验证通过
    Done(Authenticated),
}

/// 验证通过的结果。会话密钥用后清零，Debug 不打印它
pub struct Authenticated {
    pub session_key: Zeroizing<Vec<u8>>,
    pub account: Account,
}

impl std::fmt::Debug for Authenticated {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Authenticated")
            .field("session_key", &"..")
            .field("account", &self.account)
            .finish()
    }
}

/// 登记时用的 Windows 账户
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    /// 「域\用户名」，微软账户是「MicrosoftAccount\邮箱」这类，原样来自 Windows（或测试账户表）
    pub name: String,
    /// 账户的 SID（字符串形式）；测试账户表里没有
    pub sid: Option<String>,
}

/// 验证失败的原因。只在被控端本机用（日志、调用方）；对方收到的：`NotAllowed` 是 `ErrorCode::NotAllowed`，其余一律 `Denied`
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AuthFailure {
    #[error("用户名或密码不正确")]
    BadCredentials,
    #[error("账户不允许远程登录")]
    NotAllowed,
    #[error("令牌不合规")]
    Malformed,
    /// 系统接口出错，附带错误码（例如 SSPI 的 HRESULT），不带文字
    #[error("系统验证接口出错：0x{0:08x}")]
    System(u32),
}

/// 一次登记成功：交给 [`serve`] 的回调和返回值
#[derive(Clone, PartialEq, Eq)]
pub struct EnrolledClient {
    /// 主控端的 airhand 公钥，记为已配对
    pub client_key: [u8; KEY_LEN],
    pub device_name: String,
    pub account: Account,
}

impl std::fmt::Debug for EnrolledClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let key: String = self.client_key.iter().map(|b| format!("{b:02x}")).collect();
        f.debug_struct("EnrolledClient")
            .field("client_key", &key)
            .field("device_name", &self.device_name)
            .field("account", &self.account)
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// 发给主控端的那一份：本机公钥、中继证书指纹、固定控制码、版本
    pub host: HostRecord,
    /// 整个登记最多多久（含等对方说话）。默认 30 秒
    pub timeout: Duration,
}

impl ServerConfig {
    pub fn new(host: HostRecord) -> Self {
        Self {
            host,
            timeout: Duration::from_secs(30),
        }
    }
}

/// 被控端一侧的错误。给被控端自己的日志看；对方只收到 [`ErrorCode`]
#[derive(Debug, thiserror::Error)]
pub enum ServeError {
    #[error("连接出错：{0}")]
    Io(std::io::ErrorKind),
    #[error("对方发来的数据不合规")]
    Protocol,
    #[error("对方的协议版本是 {peer}，本机是 {VERSION}")]
    VersionMismatch { peer: u16 },
    #[error("尝试太频繁，已拒绝")]
    RateLimited,
    #[error("验证未通过：{0}")]
    Denied(DenyReason),
    #[error("登记超时")]
    Timeout,
    #[error("保存配对失败")]
    CallbackFailed,
    #[error("已授权的设备已满")]
    Full,
    #[error("内部错误")]
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DenyReason {
    #[error("{0}")]
    Auth(AuthFailure),
    /// NTLM 通过了，但会话密钥不合规（例如匿名登录的全 0）
    #[error("会话密钥不合规")]
    WeakSessionKey,
    /// NTLM 通过了，主控端的记录却打不开：对方不知道会话密钥（中间人原样转发 NTLM 消息时就是这样）或者程序有错
    #[error("主控端的记录打不开，可能有中间人")]
    RecordMismatch,
}

impl From<WireError> for ServeError {
    fn from(e: WireError) -> Self {
        match e {
            WireError::Io(e) => Self::Io(e.kind()),
            WireError::Malformed | WireError::BadMagic => Self::Protocol,
        }
    }
}

/// `on_enrolled` 为什么没记下这台主控端
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    /// 已授权的设备满了：对方收到 `Full`，这里返回 [`ServeError::Full`]
    Full,
    /// 别的原因（存不下）：对方收到 `Unavailable`，这里返回 [`ServeError::CallbackFailed`]
    Failed,
}

/// 处理一条登记连接。`peer` 是对方的地址（限速用）。成功时已经调过 `on_enrolled`，
/// 它返回 `Err` 时按 [`Rejection`] 回对方。
///
/// `binding` 是通道绑定：外层 TLS 里本机证书的 SHA-256 指纹，必须等于 `cfg.host.relay_fp`
/// （发给主控端钉住的就是它），不等时不登记、返回 [`ServeError::Internal`]。
pub async fn serve<S, F>(
    mut stream: S,
    peer: IpAddr,
    binding: &[u8; BINDING_LEN],
    authenticator: Box<dyn Authenticator>,
    cfg: &ServerConfig,
    limiter: &RateLimiter,
    on_enrolled: F,
) -> Result<EnrolledClient, ServeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(&EnrolledClient) -> Result<(), Rejection>,
{
    let mut reply: Option<ErrorCode> = None;
    let result = match tokio::time::timeout(
        cfg.timeout,
        run(
            &mut stream,
            peer,
            binding,
            authenticator,
            cfg,
            limiter,
            on_enrolled,
            &mut reply,
        ),
    )
    .await
    {
        Ok(r) => r,
        Err(_) => Err(ServeError::Timeout),
    };
    if let Some(code) = reply {
        // 尽力告诉对方，最多等 2 秒；对方不收也无所谓
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            write_message(&mut stream, &Message::Error(code)),
        )
        .await;
    }
    match &result {
        Ok(c) => log::info!("登记成功：设备 {:?}", c.device_name),
        Err(e) => log::warn!("登记失败（{peer}）：{e}"),
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn run<S, F>(
    stream: &mut S,
    peer: IpAddr,
    binding: &[u8; BINDING_LEN],
    authenticator: Box<dyn Authenticator>,
    cfg: &ServerConfig,
    limiter: &RateLimiter,
    on_enrolled: F,
    reply: &mut Option<ErrorCode>,
) -> Result<EnrolledClient, ServeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(&EnrolledClient) -> Result<(), Rejection>,
{
    // 本机配置错了（发给对方的指纹不是这条 TLS 用的证书）：对方钉住后连不上中继，不如现在就不登记
    if *binding != cfg.host.relay_fp {
        *reply = Some(ErrorCode::Unavailable);
        log::error!("登记：通道绑定和发给对方的中继证书指纹不一致，检查被控端配置");
        return Err(ServeError::Internal);
    }
    // 默认：出错时回「不合规」；下面按情况改
    *reply = Some(ErrorCode::Protocol);

    let (client_nonce, negotiate) = match read_message(stream).await {
        Ok(Message::ClientHello {
            version,
            client_nonce,
            token,
        }) => {
            if version != VERSION {
                *reply = Some(ErrorCode::VersionMismatch { version: VERSION });
                return Err(ServeError::VersionMismatch { peer: version });
            }
            (client_nonce, token)
        }
        Ok(_) => return Err(ServeError::Protocol),
        Err(WireError::Io(e)) => {
            *reply = None;
            return Err(ServeError::Io(e.kind()));
        }
        Err(_) => return Err(ServeError::Protocol),
    };

    if let Err(l) = limiter.precheck(peer) {
        *reply = Some(rate_limited(l.retry_after));
        return Err(ServeError::RateLimited);
    }

    let (authenticator, step) = step_blocking(authenticator, negotiate.clone()).await?;
    let challenge = match step {
        Ok(Step::Continue(t)) => t,
        Ok(Step::Done(_)) | Err(AuthFailure::Malformed) => return Err(ServeError::Protocol),
        Err(f) => {
            *reply = Some(ErrorCode::Denied);
            return Err(ServeError::Denied(DenyReason::Auth(f)));
        }
    };
    let server_nonce = random_nonce();
    write_message(
        stream,
        &Message::ServerChallenge {
            version: VERSION,
            server_nonce,
            token: challenge.clone(),
        },
    )
    .await?;

    let (authenticate, sealed) = match read_message(stream).await {
        Ok(Message::ClientAuth { token, record }) => (token, record),
        Ok(_) => return Err(ServeError::Protocol),
        Err(WireError::Io(e)) => {
            *reply = None;
            return Err(ServeError::Io(e.kind()));
        }
        Err(_) => return Err(ServeError::Protocol),
    };

    // 调 Windows 验证之前先占限速的名额。从这里起任何失败（含连接断开、超时）都算一次失败
    let permit = match limiter.begin(peer) {
        Ok(p) => p,
        Err(l) => {
            *reply = Some(rate_limited(l.retry_after));
            return Err(ServeError::RateLimited);
        }
    };

    // 之后所有验证类的失败对方都只收到 Denied
    *reply = Some(ErrorCode::Denied);
    let (_authenticator, step) = step_blocking(authenticator, authenticate.clone()).await?;
    let done = match step {
        Ok(Step::Done(d)) => d,
        Ok(Step::Continue(_)) => {
            return Err(ServeError::Denied(DenyReason::Auth(AuthFailure::Malformed)));
        }
        Err(f) => {
            // 密码对了、账户不在允许的组：单独说原因（Windows 只有密码核对通过后才查得到组）
            if f == AuthFailure::NotAllowed {
                *reply = Some(ErrorCode::NotAllowed);
            }
            return Err(ServeError::Denied(DenyReason::Auth(f)));
        }
    };
    log::debug!("登记：NTLM 验证通过，账户 {:?}", done.account.name);

    let th = transcript_hash(
        VERSION,
        binding,
        &client_nonce,
        &server_nonce,
        &negotiate,
        &challenge,
        &authenticate,
    );
    let keys = Keys::derive(&done.session_key, VERSION, &client_nonce, &server_nonce, th)
        .map_err(|_| ServeError::Denied(DenyReason::WeakSessionKey))?;
    drop(done.session_key);

    let plain = keys
        .open(Direction::ClientToServer, 0, &sealed)
        .map_err(|_| ServeError::Denied(DenyReason::RecordMismatch))?;
    // 记录能打开说明对方知道会话密钥；内容仍按不可信输入检查
    let record = ClientRecord::decode(&plain).map_err(|_| ServeError::Protocol)?;
    drop(plain);

    let enrolled = EnrolledClient {
        client_key: record.client_key,
        device_name: record.device_name,
        account: done.account,
    };

    *reply = Some(ErrorCode::Unavailable);
    let host_plain = cfg.host.encode().map_err(|_| ServeError::Internal)?;
    on_enrolled(&enrolled).map_err(|r| match r {
        Rejection::Full => {
            *reply = Some(ErrorCode::Full);
            ServeError::Full
        }
        Rejection::Failed => ServeError::CallbackFailed,
    })?;

    let sealed = keys.seal(Direction::ServerToClient, 0, &host_plain);
    *reply = None;
    write_message(stream, &Message::ServerFinish { record: sealed }).await?;
    permit.succeed();
    Ok(enrolled)
}

fn rate_limited(d: Duration) -> ErrorCode {
    ErrorCode::RateLimited {
        retry_after: u32::try_from(d.as_secs()).unwrap_or(u32::MAX),
    }
}

type StepResult = (Box<dyn Authenticator>, Result<Step, AuthFailure>);

async fn step_blocking(
    mut auth: Box<dyn Authenticator>,
    input: Vec<u8>,
) -> Result<StepResult, ServeError> {
    tokio::task::spawn_blocking(move || {
        let r = auth.step(&input);
        (auth, r)
    })
    .await
    .map_err(|_| ServeError::Internal)
}
