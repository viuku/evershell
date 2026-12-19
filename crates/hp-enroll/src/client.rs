//! 主控端一侧：用 Windows 账户登记一次。
//!
//! NTLM 用 `sspi`（标准模式的远程桌面登录验证也用它），只用 NTLMv2；密码只用来在本机算应答，不发出去。
//! 一次连接只试一次：失败就返回，重试由调用方（界面）决定，被控端那边另有限速。

use std::time::Duration;

use secrecy::SecretString;
use sspi::{
    AcquireCredentialsHandleResult, AuthIdentity, BufferType, ClientRequestFlags, CredentialUse,
    DataRepresentation, Ntlm, SecurityBuffer, SecurityStatus, Sspi, SspiImpl, Username,
};
use tokio::io::{AsyncRead, AsyncWrite};
use zeroize::Zeroizing;

use crate::crypto::{
    BINDING_LEN, ClientRecord, Direction, HostRecord, KEY_LEN, Keys, check_device_name,
    random_nonce, transcript_hash,
};
use crate::wire::{ErrorCode, Message, VERSION, WireError, read_message, write_message};

/// 登记成功后主控端拿到的东西：被控端的公钥、中继证书指纹、控制码、版本。调用方把公钥和指纹钉住
pub type Enrolled = HostRecord;

/// 用户名、域、密码的长度上限（字符）。Windows 的用户名最多 20 个字符（本地）或 104 个（UPN），留余量
const MAX_NAME: usize = 256;
/// 写进 NTLM 的「目标名」。Windows 的 NTLM 不校验它；被转发到要求核对目标名的服务（例如开了 SPN 校验的 SMB）时会对不上
const TARGET_NAME: &str = "EVERSHELL/hp-enroll";

/// 主控端一侧的错误。给界面的中文文案由调用方按种类写
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EnrollError {
    /// 验证没通过：用户名或密码不正确（被控端不细分这两种）
    #[error("验证未通过")]
    Denied,
    /// 密码正确，但账户不在允许远程登录的组
    #[error("账户不允许远程登录")]
    NotAllowed,
    /// 对方已授权的设备满了，要先在那台电脑上撤销不用的
    #[error("对方已授权的设备已满")]
    Full,
    /// 尝试太频繁，被控端要求等一会儿
    #[error("尝试过于频繁，请 {} 秒后重试", retry_after.as_secs())]
    RateLimited { retry_after: Duration },
    /// 两端的登记协议版本不同
    #[error("登记协议版本不一致（本机 {VERSION}，对方 {peer}）")]
    VersionMismatch { peer: u16 },
    /// 对方证明不了自己知道会话密钥（被控端的记录打不开）：可能有中间人，不能信任对方
    #[error("无法验证对方身份")]
    PeerNotVerified,
    /// 对方发来的数据不合规，或对方说我们的数据不合规
    #[error("数据不合规")]
    Protocol,
    /// 对方内部出错（例如存不下配对记录）
    #[error("对方暂时无法完成登记")]
    Unavailable,
    #[error("登记超时")]
    Timeout,
    #[error("连接出错：{0:?}")]
    Io(std::io::ErrorKind),
    /// 本机给的参数不合规（空密码、名字过长、设备名含控制字符）。不会发起连接
    #[error("参数不合规：{0}")]
    InvalidInput(&'static str),
    /// 本机的 NTLM 出错
    #[error("本机身份验证出错")]
    Ntlm,
}

impl From<WireError> for EnrollError {
    fn from(e: WireError) -> Self {
        match e {
            WireError::Io(e) => Self::Io(e.kind()),
            WireError::Malformed | WireError::BadMagic => Self::Protocol,
        }
    }
}

/// 用 Windows 账户登记，默认最多等 30 秒。
///
/// - `binding`：通道绑定，外层 TLS 里**实际看到的**对端证书的 SHA-256 指纹（不是期望的、也不是配置里的）。
///   被控端用自己证书的指纹；两边不同（有人在中间终结 TLS）时登记失败。登记成功还要求被控端报来的中继证书
///   指纹就是它，之后连中继时钉住的就是这一张；
/// - `username`：「用户名」「域\用户名」或「邮箱」（微软账户、域账户的 UPN），原样交给 NTLM；
/// - `domain`：远程桌面连接里单独填的域，空则不用；
/// - `password`：不能为空。这里只借用，调用方负责清零；
/// - `client_key`：本机的 airhand 公钥；`device_name`：给对方看的本机名字（1～64 个字符）。
#[allow(clippy::too_many_arguments)]
pub async fn enroll<S>(
    stream: S,
    binding: &[u8; BINDING_LEN],
    username: &str,
    domain: Option<&str>,
    password: &str,
    client_key: [u8; KEY_LEN],
    device_name: &str,
) -> Result<Enrolled, EnrollError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    enroll_with_timeout(
        stream,
        binding,
        username,
        domain,
        password,
        client_key,
        device_name,
        Duration::from_secs(30),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn enroll_with_timeout<S>(
    mut stream: S,
    binding: &[u8; BINDING_LEN],
    username: &str,
    domain: Option<&str>,
    password: &str,
    client_key: [u8; KEY_LEN],
    device_name: &str,
    timeout: Duration,
) -> Result<Enrolled, EnrollError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let record = ClientRecord {
        client_key,
        device_name: device_name.to_owned(),
    };
    let mut ntlm = NtlmClient::new(username, domain, password, &record)?;
    log::debug!("登记：以 {username:?} 开始");
    match tokio::time::timeout(timeout, run(&mut stream, binding, &mut ntlm, &record)).await {
        Ok(r) => r,
        Err(_) => Err(EnrollError::Timeout),
    }
}

async fn run<S>(
    stream: &mut S,
    binding: &[u8; BINDING_LEN],
    ntlm: &mut NtlmClient,
    record: &ClientRecord,
) -> Result<Enrolled, EnrollError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let negotiate = ntlm.negotiate()?;
    let client_nonce = random_nonce();
    write_message(
        stream,
        &Message::ClientHello {
            version: VERSION,
            client_nonce,
            token: negotiate.clone(),
        },
    )
    .await?;

    let (server_nonce, challenge) = match read_message(stream).await? {
        Message::ServerChallenge {
            version,
            server_nonce,
            token,
        } => {
            if version != VERSION {
                return Err(EnrollError::VersionMismatch { peer: version });
            }
            (server_nonce, token)
        }
        Message::Error(code) => return Err(from_code(code)),
        _ => return Err(EnrollError::Protocol),
    };

    let (authenticate, session_key) = ntlm.authenticate(&challenge)?;
    let th = transcript_hash(
        VERSION,
        binding,
        &client_nonce,
        &server_nonce,
        &negotiate,
        &challenge,
        &authenticate,
    );
    let keys = Keys::derive(&session_key, VERSION, &client_nonce, &server_nonce, th)
        .map_err(|_| EnrollError::Ntlm)?;
    drop(session_key);

    let plain = record
        .encode()
        .map_err(|_| EnrollError::InvalidInput("设备名"))?;
    let sealed = keys.seal(Direction::ClientToServer, 0, &plain);
    drop(plain);
    write_message(
        stream,
        &Message::ClientAuth {
            token: authenticate,
            record: sealed,
        },
    )
    .await?;

    let sealed = match read_message(stream).await? {
        Message::ServerFinish { record } => record,
        Message::Error(code) => return Err(from_code(code)),
        _ => return Err(EnrollError::Protocol),
    };
    let plain = keys
        .open(Direction::ServerToClient, 0, &sealed)
        .map_err(|_| EnrollError::PeerNotVerified)?;
    // 记录能打开说明对方知道会话密钥；内容仍按不可信输入检查
    let host = HostRecord::decode(&plain).map_err(|_| EnrollError::Protocol)?;
    // 被控端说的中继证书必须就是这条连接用的那一张（绑定已经混进钥匙，这里再明着核对一次）
    if host.relay_fp != *binding {
        return Err(EnrollError::PeerNotVerified);
    }
    Ok(host)
}

fn from_code(code: ErrorCode) -> EnrollError {
    match code {
        ErrorCode::Denied => EnrollError::Denied,
        ErrorCode::NotAllowed => EnrollError::NotAllowed,
        ErrorCode::Full => EnrollError::Full,
        // 对方要求等的时间限在 1 秒到 1 小时，免得界面显示离谱的数
        ErrorCode::RateLimited { retry_after } => EnrollError::RateLimited {
            retry_after: Duration::from_secs(u64::from(retry_after.clamp(1, 3600))),
        },
        ErrorCode::VersionMismatch { version } => EnrollError::VersionMismatch { peer: version },
        ErrorCode::Protocol => EnrollError::Protocol,
        ErrorCode::Unavailable => EnrollError::Unavailable,
    }
}

/// sspi 的 NTLM 客户端。凭据在 sspi 里用 `SecretString` / 可清零的缓冲存着
pub(crate) struct NtlmClient {
    ntlm: Ntlm,
    creds: Option<sspi::AuthIdentityBuffers>,
}

impl NtlmClient {
    fn new(
        username: &str,
        domain: Option<&str>,
        password: &str,
        record: &ClientRecord,
    ) -> Result<Self, EnrollError> {
        let domain = domain.filter(|d| !d.is_empty());
        if username.is_empty()
            || username.chars().count() > MAX_NAME
            || username.chars().any(char::is_control)
        {
            return Err(EnrollError::InvalidInput("用户名"));
        }
        if domain.is_some_and(|d| d.chars().count() > MAX_NAME || d.chars().any(char::is_control)) {
            return Err(EnrollError::InvalidInput("域"));
        }
        // 空密码一律不发：Windows 默认也不允许空密码账户从网络登录
        if password.is_empty() || password.chars().count() > MAX_NAME {
            return Err(EnrollError::InvalidInput("密码"));
        }
        check_device_name(&record.device_name).map_err(|_| EnrollError::InvalidInput("设备名"))?;
        Self::unchecked(username, domain, password)
    }

    /// 不检查参数（测试里用来造「空密码」这类正常客户端不会发的请求）
    pub(crate) fn unchecked(
        username: &str,
        domain: Option<&str>,
        password: &str,
    ) -> Result<Self, EnrollError> {
        let username =
            Username::new(username, domain).map_err(|_| EnrollError::InvalidInput("用户名"))?;
        let identity = AuthIdentity {
            username,
            password: SecretString::from(password.to_owned()),
        };
        // 不报本机的电脑名（NTLM 的 Workstation 字段留空）
        let mut ntlm = Ntlm::with_config(sspi::ntlm::NtlmConfig {
            client_computer_name: None,
        });
        let AcquireCredentialsHandleResult {
            credentials_handle, ..
        } = ntlm
            .acquire_credentials_handle()
            .with_credential_use(CredentialUse::Outbound)
            .with_auth_data(&identity)
            .execute(&mut ntlm)
            .map_err(|_| EnrollError::Ntlm)?;
        Ok(Self {
            ntlm,
            creds: credentials_handle,
        })
    }

    fn step(&mut self, input: Option<&[u8]>) -> Result<(SecurityStatus, Vec<u8>), EnrollError> {
        let mut input_buf = [SecurityBuffer::new(
            input.unwrap_or_default().to_vec(),
            BufferType::Token,
        )];
        let mut output = [SecurityBuffer::new(Vec::new(), BufferType::Token)];
        // 要求签名和加密，NTLM 才会协商 KEY_EXCH：会话密钥是主控端新取的随机数，而不是由应答推出来的
        let builder = self
            .ntlm
            .initialize_security_context()
            .with_credentials_handle(&mut self.creds)
            .with_context_requirements(
                ClientRequestFlags::INTEGRITY | ClientRequestFlags::CONFIDENTIALITY,
            )
            .with_target_data_representation(DataRepresentation::Native)
            .with_output(&mut output);
        let mut builder = if input.is_some() {
            builder.with_input(&mut input_buf)
        } else {
            builder
        };
        builder.target_name = Some(TARGET_NAME);
        let result = SspiImpl::initialize_security_context_impl(&mut self.ntlm, &mut builder)
            .and_then(|mut g| g.resolve_to_result())
            .map_err(|_| EnrollError::Ntlm)?;
        let token = std::mem::take(&mut output[0].buffer);
        Ok((result.status, token))
    }

    pub(crate) fn negotiate(&mut self) -> Result<Vec<u8>, EnrollError> {
        match self.step(None)? {
            (SecurityStatus::ContinueNeeded, t) if !t.is_empty() => Ok(t),
            _ => Err(EnrollError::Ntlm),
        }
    }

    /// 喂 CHALLENGE，得到 AUTHENTICATE 和会话密钥。CHALLENGE 是对方给的，解析失败算对方的数据不合规
    pub(crate) fn authenticate(
        &mut self,
        challenge: &[u8],
    ) -> Result<(Vec<u8>, Zeroizing<Vec<u8>>), EnrollError> {
        let (status, token) = self
            .step(Some(challenge))
            .map_err(|_| EnrollError::Protocol)?;
        if !matches!(status, SecurityStatus::Ok | SecurityStatus::CompleteNeeded)
            || token.is_empty()
        {
            return Err(EnrollError::Protocol);
        }
        let keys = self
            .ntlm
            .query_context_session_key()
            .map_err(|_| EnrollError::Ntlm)?;
        use secrecy::ExposeSecret;
        let session_key = Zeroizing::new(keys.session_key.expose_secret().to_vec());
        Ok((token, session_key))
    }
}
