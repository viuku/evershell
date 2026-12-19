//! **只用于测试，不用于生产**：用 sspi 的 NTLM 服务端一侧加一张内存里的账户表，冒充 Windows 做验证，
//! 让 Mac 上能把整个登记流程（含真正的 NTLMv2 质询应答和会话密钥）跑起来。
//!
//! 做法照 sspi 自己的 CredSSP 服务端：第二步先不给凭据，读出对方报的用户名，到账户表里找出密码交给
//! sspi 核对。找不到的用户也用一个随机密码走完同样的计算，让「用户不存在」和「密码错」在这一层看起来一样。
//! 空密码账户一律拒绝（同 Windows 默认的「空密码账户只能本机登录」）。

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use secrecy::{ExposeSecret, SecretString};
use sspi::{
    AuthIdentity, AuthIdentityBuffers, BufferType, CredentialUse, DataRepresentation, Ntlm,
    SecurityBuffer, SecurityStatus, ServerRequestFlags, Sspi, SspiEx, SspiImpl, Username,
};
use zeroize::Zeroizing;

use crate::server::{Account, AuthFailure, Authenticated, Authenticator, Step};

/// 测试账户。用明显的假值
#[derive(Clone)]
pub struct TestAccount {
    pub user: String,
    pub domain: Option<String>,
    pub password: String,
    /// 在不在「允许登记」的组里
    pub allowed: bool,
}

impl TestAccount {
    pub fn new(user: &str, password: &str) -> Self {
        Self {
            user: user.into(),
            domain: None,
            password: password.into(),
            allowed: true,
        }
    }
}

/// 一次连接一个；账户表和计数器在多次连接间共享
pub struct NtlmTestAuthenticator {
    ntlm: Ntlm,
    creds: Option<AuthIdentityBuffers>,
    accounts: Arc<Vec<TestAccount>>,
    stage: u8,
    /// 走到「核对密码」这一步的次数（测试限速是否在验证之前）
    verifications: Arc<AtomicUsize>,
}

impl NtlmTestAuthenticator {
    pub fn new(accounts: Arc<Vec<TestAccount>>, verifications: Arc<AtomicUsize>) -> Self {
        let mut ntlm = Ntlm::new();
        let creds = ntlm
            .acquire_credentials_handle()
            .with_credential_use(CredentialUse::Inbound)
            .execute(&mut ntlm)
            .expect("服务端凭据")
            .credentials_handle;
        Self {
            ntlm,
            creds,
            accounts,
            stage: 0,
            verifications,
        }
    }

    fn accept(&mut self, input: &[u8]) -> Result<(SecurityStatus, Vec<u8>), AuthFailure> {
        let mut input = [SecurityBuffer::new(input.to_vec(), BufferType::Token)];
        let mut output = [SecurityBuffer::new(Vec::new(), BufferType::Token)];
        let builder = self
            .ntlm
            .accept_security_context()
            .with_credentials_handle(&mut self.creds)
            .with_context_requirements(ServerRequestFlags::empty())
            .with_target_data_representation(DataRepresentation::Native)
            .with_output(&mut output)
            .with_input(&mut input);
        let r = SspiImpl::accept_security_context_impl(&mut self.ntlm, builder)
            .and_then(|mut g| g.resolve_to_result())
            .map_err(|_| AuthFailure::Malformed)?;
        Ok((r.status, std::mem::take(&mut output[0].buffer)))
    }

    fn verify(&mut self) -> Result<Authenticated, AuthFailure> {
        self.verifications.fetch_add(1, Ordering::SeqCst);
        let wire = self
            .ntlm
            .query_context_names()
            .map_err(|_| AuthFailure::Malformed)?
            .username;
        let found = self.accounts.iter().find(|a| {
            Username::new(&a.user, a.domain.as_deref()).is_ok_and(|u| u.eq_ignore_ascii_case(&wire))
        });
        // 找不到的用户也照样核对一遍（用一个对方不可能猜中的随机密码）
        let password = match found {
            Some(a) if !a.password.is_empty() => Zeroizing::new(a.password.clone()),
            _ => {
                let mut r = [0u8; 24];
                getrandom::fill(&mut r).expect("随机数");
                Zeroizing::new(r.iter().map(|b| format!("{b:02x}")).collect())
            }
        };
        let candidate = AuthIdentity {
            username: wire.clone(),
            password: SecretString::from(password.to_string()),
        };
        self.ntlm
            .custom_set_auth_identities(vec![candidate])
            .map_err(|_| AuthFailure::BadCredentials)?;
        self.ntlm
            .complete_auth_token(&mut [])
            .map_err(|_| AuthFailure::BadCredentials)?;
        let found = found.ok_or(AuthFailure::BadCredentials)?;
        if found.password.is_empty() {
            return Err(AuthFailure::BadCredentials);
        }
        if !found.allowed {
            return Err(AuthFailure::NotAllowed);
        }
        let key = self
            .ntlm
            .query_context_session_key()
            .map_err(|_| AuthFailure::System(0))?;
        Ok(Authenticated {
            session_key: Zeroizing::new(key.session_key.expose_secret().to_vec()),
            account: Account {
                name: wire.inner().to_owned(),
                sid: None,
            },
        })
    }
}

impl Authenticator for NtlmTestAuthenticator {
    fn step(&mut self, input: &[u8]) -> Result<Step, AuthFailure> {
        match self.stage {
            0 => {
                self.stage = 1;
                match self.accept(input)? {
                    (SecurityStatus::ContinueNeeded, t) if !t.is_empty() => Ok(Step::Continue(t)),
                    _ => Err(AuthFailure::Malformed),
                }
            }
            1 => {
                self.stage = 2;
                match self.accept(input)? {
                    (SecurityStatus::CompleteNeeded | SecurityStatus::Ok, _) => {
                        self.verify().map(Step::Done)
                    }
                    _ => Err(AuthFailure::Malformed),
                }
            }
            _ => Err(AuthFailure::Malformed),
        }
    }
}
