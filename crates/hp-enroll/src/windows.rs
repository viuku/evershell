//! 被控端一侧的 Windows 验证：系统的 SSPI（NTLM 包）。只在 Windows 上编译。
//!
//! 2026-12-19 在 Windows 11 上用本地账户实测过（`examples/enroll_selftest.rs`），结果和还没验证的情况见
//! docs/specs/high-performance-v2.md「Windows 账户登记的真机实测」。
//!
//! 流程：
//! 1. `AcquireCredentialsHandleW(NULL, "NTLM", SECPKG_CRED_INBOUND)`：服务端凭据，用服务自己的身份（LocalSystem）。
//! 2. 第一次 `AcceptSecurityContext`：喂 NEGOTIATE，得到 CHALLENGE（`SEC_I_CONTINUE_NEEDED`）。
//! 3. 第二次：喂 AUTHENTICATE。LSA 核对应答（本地账户查本机 SAM，域账户转给域控制器，微软账户用本机缓存的
//!    密码哈希），通过时 `SEC_E_OK`。账户锁定、错误密码计数这些都由 Windows 自己处理，所以我们在调它之前限速。
//! 4. `QueryContextAttributesW(SECPKG_ATTR_SESSION_KEY)`：取会话密钥（NTLM 是 16 字节），复制后把系统给的那份清零再释放。
//! 5. `QuerySecurityContextToken`：取登录令牌，读用户 SID 和组（`TokenUser`、`TokenGroups`），交给
//!    [`crate::policy::check_token`] 判断；`LookupAccountSidW` 取「域\用户名」给被控端的配对列表看。
//!
//! **为什么用 "NTLM" 包而不是 "Negotiate"**：主控端（sspi）发的是裸 NTLM 消息，不是 SPNEGO 包着的。
//! Negotiate 包虽然也认得裸 NTLM，但多了一层协商，行为取决于系统版本和策略（例如以后 Windows 默认关掉 NTLM
//! 时 Negotiate 可能改走别的路），出了问题更难查。我们只要 NTLM，就直接点名 NTLM：两端一致，失败的样子也单一。
//! 系统用组策略禁用了 NTLM（「限制 NTLM：传入 NTLM 流量 = 拒绝所有」）时两者都会失败，登记做不了，要退回别的办法。
//!
//! `ASC_REQ_CONFIDENTIALITY | ASC_REQ_INTEGRITY`：和主控端要求的一致，NTLM 才会协商 KEY_EXCH（会话密钥是主控端
//! 新取的随机数）。不加 `ASC_REQ_ALLOW_NULL_SESSION`：匿名登录直接失败。

use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};

use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, SEC_E_INVALID_TOKEN, SEC_E_LOGON_DENIED, SEC_E_OK,
    SEC_I_COMPLETE_AND_CONTINUE, SEC_I_COMPLETE_NEEDED, SEC_I_CONTINUE_NEEDED,
};
use windows_sys::Win32::Security::Authentication::Identity::{
    ASC_REQ_CONFIDENTIALITY, ASC_REQ_INTEGRITY, AcceptSecurityContext, AcquireCredentialsHandleW,
    DeleteSecurityContext, FreeContextBuffer, FreeCredentialsHandle, QueryContextAttributesW,
    QuerySecurityContextToken, QuerySecurityPackageInfoW, SECBUFFER_TOKEN, SECBUFFER_VERSION,
    SECPKG_ATTR_SESSION_KEY, SECPKG_CRED_INBOUND, SECURITY_NATIVE_DREP, SecBuffer, SecBufferDesc,
    SecPkgContext_SessionKey, SecPkgInfoW,
};
use windows_sys::Win32::Security::Credentials::SecHandle;
use windows_sys::Win32::Security::{
    GetLengthSid, GetTokenInformation, IsValidSid, LookupAccountSidW, PSID, SID_AND_ATTRIBUTES,
    SID_NAME_USE, TOKEN_GROUPS, TOKEN_USER, TokenGroups, TokenUser,
};
use zeroize::Zeroizing;

use crate::policy::{Sid, check_token};
use crate::server::{Account, AuthFailure, Authenticated, Authenticator, Step};

/// NTLM 令牌上限的兜底值（查不到包信息时用）。Windows 的 NTLM 报的是 2888
const FALLBACK_MAX_TOKEN: usize = 2888;
/// 和协议层的上限一致：对方的令牌超过它在读帧时就被拒了，这里再防一次
const MAX_INPUT: usize = crate::wire::MAX_TOKEN;

/// 一次连接一个。`Drop` 时释放上下文和凭据
pub struct WindowsAuthenticator {
    cred: SecHandle,
    ctx: Option<SecHandle>,
    stage: u8,
    max_token: usize,
    diag: Option<Arc<Mutex<Diagnostics>>>,
}

/// 给自测程序看的验证过程（[`WindowsAuthenticator::with_diagnostics`]）。不含密码、会话密钥、令牌内容
#[derive(Debug, Default, Clone)]
pub struct Diagnostics {
    /// 两次 `AcceptSecurityContext` 的返回值
    pub first_step: Option<i32>,
    pub second_step: Option<i32>,
    /// 两次调用分别在哪个线程上
    pub threads: Vec<String>,
    pub session_key_len: Option<usize>,
    pub user_sid: Option<String>,
    pub account: Option<String>,
    /// 令牌里管理员组（S-1-5-32-544）、「远程桌面用户」组（S-1-5-32-555）的属性；`None`：不在令牌里
    pub administrators: Option<u32>,
    pub remote_desktop_users: Option<u32>,
    /// [`check_token`] 的结论
    pub policy: Option<Result<(), AuthFailure>>,
}

// SSPI 的句柄是进程内的不透明值，可以在别的线程上用（服务端在阻塞线程池里调用，前后两次可能不在同一个线程）。
// 2026-12-19 真机核对过：两步分别在不同的线程上调用也正常（自测程序的 `--hop`）。
unsafe impl Send for WindowsAuthenticator {}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

impl WindowsAuthenticator {
    pub fn new() -> Result<Self, AuthFailure> {
        let package = wide("NTLM");
        let max_token = unsafe {
            let mut info: *mut SecPkgInfoW = null_mut();
            let hr = QuerySecurityPackageInfoW(package.as_ptr(), &mut info);
            if hr == SEC_E_OK && !info.is_null() {
                let n = (*info).cbMaxToken as usize;
                FreeContextBuffer(info.cast());
                n.clamp(256, 64 * 1024)
            } else {
                FALLBACK_MAX_TOKEN
            }
        };
        let mut cred = SecHandle::default();
        let mut expiry = 0i64;
        let hr = unsafe {
            AcquireCredentialsHandleW(
                null(),
                package.as_ptr(),
                SECPKG_CRED_INBOUND,
                null(),
                null(),
                None,
                null(),
                &mut cred,
                &mut expiry,
            )
        };
        if hr != SEC_E_OK {
            return Err(AuthFailure::System(hr as u32));
        }
        Ok(Self {
            cred,
            ctx: None,
            stage: 0,
            max_token,
            diag: None,
        })
    }

    /// 把验证过程记进 `diag`（自测用）
    pub fn with_diagnostics(mut self, diag: Arc<Mutex<Diagnostics>>) -> Self {
        self.diag = Some(diag);
        self
    }

    fn note(&self, f: impl FnOnce(&mut Diagnostics)) {
        if let Some(d) = &self.diag
            && let Ok(mut d) = d.lock()
        {
            f(&mut d);
        }
    }

    /// 调一次 AcceptSecurityContext。返回状态码和输出令牌
    fn accept(&mut self, input: &[u8]) -> Result<(i32, Vec<u8>), AuthFailure> {
        if input.is_empty() || input.len() > MAX_INPUT {
            return Err(AuthFailure::Malformed);
        }
        // 系统要的是可写指针，但输入缓冲不会被改；复制一份免得把只读数据交出去
        let mut in_copy = input.to_vec();
        let mut in_buf = SecBuffer {
            cbBuffer: in_copy.len() as u32,
            BufferType: SECBUFFER_TOKEN,
            pvBuffer: in_copy.as_mut_ptr().cast(),
        };
        let in_desc = SecBufferDesc {
            ulVersion: SECBUFFER_VERSION,
            cBuffers: 1,
            pBuffers: &mut in_buf,
        };
        let mut out = vec![0u8; self.max_token];
        let mut out_buf = SecBuffer {
            cbBuffer: out.len() as u32,
            BufferType: SECBUFFER_TOKEN,
            pvBuffer: out.as_mut_ptr().cast(),
        };
        let mut out_desc = SecBufferDesc {
            ulVersion: SECBUFFER_VERSION,
            cBuffers: 1,
            pBuffers: &mut out_buf,
        };
        let mut attrs = 0u32;
        let mut expiry = 0i64;
        // 第一次：phContext 传空，系统把新上下文写进 ctx；之后：phContext 和 phNewContext 传同一个句柄（文档允许）
        let first = self.ctx.is_none();
        let mut ctx = self.ctx.unwrap_or_default();
        let ctx_ptr: *mut SecHandle = &mut ctx;
        let hr = unsafe {
            AcceptSecurityContext(
                &self.cred,
                if first { null() } else { ctx_ptr },
                &in_desc,
                ASC_REQ_CONFIDENTIALITY | ASC_REQ_INTEGRITY,
                SECURITY_NATIVE_DREP,
                ctx_ptr,
                &mut out_desc,
                &mut attrs,
                &mut expiry,
            )
        };
        // 第一次调用成功（含「要继续」）时系统建了新上下文，记下来，Drop 时删掉
        if first
            && (hr == SEC_E_OK
                || hr == SEC_I_CONTINUE_NEEDED
                || hr == SEC_I_COMPLETE_NEEDED
                || hr == SEC_I_COMPLETE_AND_CONTINUE)
        {
            self.ctx = Some(ctx);
        } else if !first {
            // 之后的调用系统可能原样写回同一个句柄；照样记下
            self.ctx = Some(ctx);
        }
        let n = (out_buf.cbBuffer as usize).min(out.len());
        out.truncate(n);
        self.note(|d| {
            if first {
                d.first_step = Some(hr);
            } else {
                d.second_step = Some(hr);
            }
            d.threads.push(format!("{:?}", std::thread::current().id()));
        });
        Ok((hr, out))
    }

    fn finish(&mut self) -> Result<Authenticated, AuthFailure> {
        let ctx = self.ctx.ok_or(AuthFailure::System(0))?;
        let session_key = unsafe { session_key(&ctx)? };
        let token = unsafe {
            let mut h: *mut c_void = null_mut();
            let hr = QuerySecurityContextToken(&ctx, &mut h);
            if hr != SEC_E_OK || h.is_null() {
                return Err(AuthFailure::System(hr as u32));
            }
            OwnedHandle(h)
        };
        let (user, groups) = unsafe { read_token(token.0)? };
        let name =
            unsafe { account_name(user.1.as_ptr() as PSID) }.unwrap_or_else(|| user.0.to_string());
        let policy = check_token(&user.0, &groups);
        self.note(|d| {
            d.session_key_len = Some(session_key.len());
            d.user_sid = Some(user.0.to_string());
            d.account = Some(name.clone());
            let attrs = |rid: &str| {
                groups
                    .iter()
                    .find(|(g, _)| g.to_string() == rid)
                    .map(|(_, a)| *a)
            };
            d.administrators = attrs("S-1-5-32-544");
            d.remote_desktop_users = attrs("S-1-5-32-555");
            d.policy = Some(policy);
        });
        policy?;
        Ok(Authenticated {
            session_key,
            account: Account {
                name,
                sid: Some(user.0.to_string()),
            },
        })
    }
}

impl Authenticator for WindowsAuthenticator {
    fn step(&mut self, input: &[u8]) -> Result<Step, AuthFailure> {
        match self.stage {
            0 => {
                self.stage = 1;
                let (hr, out) = self.accept(input)?;
                if hr == SEC_I_CONTINUE_NEEDED && !out.is_empty() {
                    Ok(Step::Continue(out))
                } else if hr == SEC_E_INVALID_TOKEN || hr == SEC_E_OK {
                    Err(AuthFailure::Malformed)
                } else {
                    Err(AuthFailure::System(hr as u32))
                }
            }
            1 => {
                self.stage = 2;
                let (hr, _out) = self.accept(input)?;
                // SEC_I_COMPLETE_NEEDED 只在 DCE 风格的 NTLM 里出现，我们不要求它；真出现了当系统出错处理，
                // 不去调 CompleteAuthToken（2026-12-19 真机核对：第二步通过时是 SEC_E_OK，密码错是 SEC_E_LOGON_DENIED）
                match hr {
                    SEC_E_OK => self.finish().map(Step::Done),
                    SEC_E_LOGON_DENIED => Err(AuthFailure::BadCredentials),
                    SEC_E_INVALID_TOKEN => Err(AuthFailure::Malformed),
                    // 还要继续（多于两步）不是 NTLM 的正常流程
                    SEC_I_CONTINUE_NEEDED | SEC_I_COMPLETE_AND_CONTINUE => {
                        Err(AuthFailure::Malformed)
                    }
                    other => Err(AuthFailure::System(other as u32)),
                }
            }
            _ => Err(AuthFailure::Malformed),
        }
    }
}

impl Drop for WindowsAuthenticator {
    fn drop(&mut self) {
        unsafe {
            if let Some(ctx) = self.ctx.take() {
                DeleteSecurityContext(&ctx);
            }
            FreeCredentialsHandle(&self.cred);
        }
    }
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

/// 取会话密钥：复制一份，再把系统分配的那份清零后释放
unsafe fn session_key(ctx: &SecHandle) -> Result<Zeroizing<Vec<u8>>, AuthFailure> {
    let mut sk = SecPkgContext_SessionKey::default();
    let hr = unsafe {
        QueryContextAttributesW(
            ctx,
            SECPKG_ATTR_SESSION_KEY,
            (&mut sk as *mut SecPkgContext_SessionKey).cast(),
        )
    };
    if hr != SEC_E_OK || sk.SessionKey.is_null() {
        return Err(AuthFailure::System(hr as u32));
    }
    let len = sk.SessionKeyLength as usize;
    let out = if (16..=64).contains(&len) {
        Some(Zeroizing::new(
            unsafe { std::slice::from_raw_parts(sk.SessionKey, len) }.to_vec(),
        ))
    } else {
        None
    };
    unsafe {
        for i in 0..len.min(64) {
            std::ptr::write_volatile(sk.SessionKey.add(i), 0);
        }
        FreeContextBuffer(sk.SessionKey.cast());
    }
    // 长度不对就当系统出错，不用（2026-12-19 真机核对：NTLM 给的是 16 字节，和主控端 sspi 算出的一致）
    out.ok_or(AuthFailure::System(0))
}

/// 读 GetTokenInformation 的变长结果。用 `u64` 数组保证对齐
unsafe fn token_info(token: HANDLE, class: i32) -> Result<Vec<u64>, AuthFailure> {
    let mut len = 0u32;
    unsafe { GetTokenInformation(token, class, null_mut(), 0, &mut len) };
    if len == 0 || len > 1 << 20 {
        return Err(AuthFailure::System(0));
    }
    let mut buf = vec![0u64; (len as usize).div_ceil(8)];
    let ok = unsafe { GetTokenInformation(token, class, buf.as_mut_ptr().cast(), len, &mut len) };
    if ok == 0 {
        return Err(AuthFailure::System(0));
    }
    Ok(buf)
}

/// 把一个 SID 指针读成字节再解析。返回解析结果和原始字节（后面 LookupAccountSidW 要用）
unsafe fn read_sid(p: PSID) -> Option<(Sid, Vec<u8>)> {
    if p.is_null() || unsafe { IsValidSid(p) } == 0 {
        return None;
    }
    let len = unsafe { GetLengthSid(p) } as usize;
    if len == 0 || len > 68 {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(p as *const u8, len) }.to_vec();
    Sid::from_bytes(&bytes).map(|s| (s, bytes))
}

type UserSid = (Sid, Vec<u8>);

unsafe fn read_token(token: HANDLE) -> Result<(UserSid, Vec<(Sid, u32)>), AuthFailure> {
    let user_buf = unsafe { token_info(token, TokenUser)? };
    let user = unsafe { &*(user_buf.as_ptr() as *const TOKEN_USER) };
    let user = unsafe { read_sid(user.User.Sid) }.ok_or(AuthFailure::System(0))?;

    let groups_buf = unsafe { token_info(token, TokenGroups)? };
    let tg = groups_buf.as_ptr() as *const TOKEN_GROUPS;
    let count = unsafe { (*tg).GroupCount } as usize;
    // 组数和缓冲长度对得上才读（每项至少一个 SID_AND_ATTRIBUTES）
    if count > (groups_buf.len() * 8) / std::mem::size_of::<SID_AND_ATTRIBUTES>() {
        return Err(AuthFailure::System(0));
    }
    let first = unsafe { std::ptr::addr_of!((*tg).Groups) } as *const SID_AND_ATTRIBUTES;
    let entries = unsafe { std::slice::from_raw_parts(first, count) };
    let mut groups = Vec::with_capacity(count);
    for e in entries {
        if let Some((sid, _)) = unsafe { read_sid(e.Sid) } {
            groups.push((sid, e.Attributes));
        }
    }
    Ok((user, groups))
}

/// 「域\用户名」。查不到就返回 None（调用方退回 SID 字符串）
unsafe fn account_name(sid: PSID) -> Option<String> {
    let mut name = [0u16; 256];
    let mut domain = [0u16; 256];
    let mut name_len = name.len() as u32;
    let mut domain_len = domain.len() as u32;
    let mut kind: SID_NAME_USE = 0;
    let ok = unsafe {
        LookupAccountSidW(
            null(),
            sid,
            name.as_mut_ptr(),
            &mut name_len,
            domain.as_mut_ptr(),
            &mut domain_len,
            &mut kind,
        )
    };
    if ok == 0 {
        return None;
    }
    let name = String::from_utf16_lossy(&name[..(name_len as usize).min(name.len())]);
    let domain = String::from_utf16_lossy(&domain[..(domain_len as usize).min(domain.len())]);
    Some(if domain.is_empty() {
        name
    } else {
        format!("{domain}\\{name}")
    })
}
