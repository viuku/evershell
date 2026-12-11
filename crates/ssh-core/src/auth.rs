//! 登录认证：先 none，再按认证配置用密码或私钥，服务器要求多重认证时接着走密码或键盘交互。
//!
//! 键盘交互认证（RFC 4256，二次验证常用）要问用户时，经 [`Prompter`] 把提问交给界面、等回答。
//! 流程、报错和安全上的取舍见 docs/specs/keyboard-interactive.md。

use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{AuthResult, Handle, KeyboardInteractiveAuthResponse, Prompt};
use russh::keys::{Algorithm, PrivateKey, PrivateKeyWithHashAlg};
use russh::{MethodKind, MethodSet};
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroize;

use crate::server_id::Software;
use crate::{Auth, AuthFailure, Client, ConnectConfig, Error, Result, keys, now, text, timeout};

/// 键盘交互认证里服务器的一轮提问。文字都是服务器给的，已经清掉控制字符（[`text::untrusted_multiline`]），
/// 界面只当纯文本显示
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbdRequest {
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<KbdPrompt>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KbdPrompt {
    pub prompt: String,
    /// 输入时要不要显示明文（验证码一般不显示）
    pub echo: bool,
}

/// 用户的回答，每个提示一项，顺序和提示一致。不保存、不进日志：不派生 Debug，被丢弃时清零
pub struct KbdAnswers(Vec<String>);

impl KbdAnswers {
    pub fn new(answers: Vec<String>) -> Self {
        Self(answers)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// 交给 russh 发出去。russh 编码后丢弃那一份，不归我们清零（密码也一样）
    fn take(&mut self) -> Vec<String> {
        std::mem::take(&mut self.0)
    }
}

impl Drop for KbdAnswers {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// 一次提问。界面回答后 `reply.send(Some(..))`，取消送 None；`reply` 被丢掉也算取消
pub struct KbdQuestion {
    pub request: KbdRequest,
    pub reply: oneshot::Sender<Option<KbdAnswers>>,
}

/// 认证时向界面提问的通道，放进 [`ConnectConfig::prompter`]。用通道而不是回调：
/// 浏览器里的 JS 函数不能跨线程，通道的两头各在本平台的任务里跑
#[derive(Clone)]
pub struct Prompter(mpsc::UnboundedSender<KbdQuestion>);

impl Prompter {
    /// 返回放进连接参数的一头和收问题的一头。连接结束后（`ConnectConfig` 和它的副本都丢掉了）收的一头读到 None
    pub fn new() -> (Self, mpsc::UnboundedReceiver<KbdQuestion>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Self(tx), rx)
    }

    /// 提一个问题，返回等回答的一头；收问题的一头已经不在了返回 None
    pub fn ask(&self, request: KbdRequest) -> Option<oneshot::Receiver<Option<KbdAnswers>>> {
        let (reply, rx) = oneshot::channel();
        self.0.send(KbdQuestion { request, reply }).ok()?;
        Some(rx)
    }
}

impl fmt::Debug for Prompter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Prompter(..)")
    }
}

/// 通过一步以后服务器还要别的（多重认证），最多接着走几步
const MAX_STEPS: usize = 6;
/// 一次键盘交互最多几轮、每轮最多几个提示；正常的二次验证一两轮、一两个提示
const MAX_KBD_ROUNDS: usize = 20;
const MAX_PROMPTS: usize = 10;

/// 登录认证。没通过返回的错误说明原因，界面按 [`Error::AuthFailed`] 的文字决定要不要弹框要密码。
/// `server`：服务器自报的软件和版本，私钥被拒时用来说明是不是它不认这种私钥
pub(crate) async fn authenticate(
    handle: &mut Handle<Client>,
    user: &str,
    auth: &Auth,
    cfg: &ConnectConfig,
    server: Option<Software>,
) -> Result<()> {
    let mut a = Authenticator { handle, user, cfg, clock: Clock::new(cfg.auth_timeout), server, key: None };
    a.run(auth).await
}

/// 认证的时限只算等服务器的时间：等用户输入验证码的时间另算（[`ConnectConfig::prompt_timeout`]）
struct Clock {
    left: Duration,
    total: Duration,
}

impl Clock {
    fn new(total: Duration) -> Self {
        Self { left: total, total }
    }

    async fn server<T>(&mut self, fut: impl Future<Output = std::result::Result<T, russh::Error>>) -> Result<T> {
        let started = now();
        let r = timeout(self.left, fut).await;
        self.left = self.left.saturating_sub(started.elapsed());
        match r {
            Some(r) => Ok(r?),
            None => Err(Error::Connect(format!("服务器在 {} 秒内未完成登录认证", self.total.as_secs()))),
        }
    }
}

/// 一步认证的结果
struct Step {
    result: AuthResult,
    method: MethodKind,
    /// 键盘交互这一步里，用保存的密码自动答过、问过用户
    auto_answered: bool,
    asked_user: bool,
}

impl Step {
    fn new(result: AuthResult, method: MethodKind) -> Self {
        Self { result, method, auto_answered: false, asked_user: false }
    }
}

struct Authenticator<'a> {
    handle: &'a mut Handle<Client>,
    user: &'a str,
    cfg: &'a ConnectConfig,
    clock: Clock,
    server: Option<Software>,
    /// 用来登录的私钥是什么类型，试过私钥以后才有
    key: Option<Algorithm>,
}

impl Authenticator<'_> {
    /// 先用 none 方式（RFC 4252 5.2 节）问服务器要不要认证，OpenSSH 和 FinalShell 用的 JSch 都这么做。
    /// 不需要认证的服务器、没设密码的账号（OpenSSH 的 PermitEmptyPasswords、dropbear 的 -B）
    /// 在这一步就放行，密码和私钥都不用发出去。没放行时服务器会列出它接受哪些方式，
    /// 不接受我们这种的就直接说明，不白发一次密码
    async fn run(&mut self, auth: &Auth) -> Result<()> {
        let allowed = match self.clock.server(self.handle.authenticate_none(self.user)).await? {
            AuthResult::Success => return Ok(()),
            AuthResult::Failure { remaining_methods, .. } => remaining_methods,
        };
        let (password, key_auth) = match auth {
            Auth::Password(p) => (p.as_str(), false),
            Auth::PrivateKey { password, .. } => (password.as_deref().unwrap_or(""), true),
        };
        let password = Some(password).filter(|p| !p.is_empty());

        let mut step = match auth {
            Auth::Password(_) if accepts(&allowed, MethodKind::Password) => {
                // 空密码只靠上面的 none。真把空密码发给要密码的服务器，它的日志里会多一条密码错误，
                // fail2ban 这类工具会算进封禁次数
                let Some(password) = password else {
                    return Err(Error::AuthFailed(AuthFailure::PasswordRequired));
                };
                self.password(password).await?
            }
            // 走 PAM 的服务器常常关了密码认证、只用键盘交互问密码
            Auth::Password(_) if allowed.contains(&MethodKind::KeyboardInteractive) => {
                self.keyboard_interactive(password, key_auth).await?
            }
            Auth::Password(_) => return Err(not_accepted(MethodKind::Password, &allowed)),
            // 服务器不接受私钥时不自动改走键盘交互：用户选的是私钥，改不改由用户定
            Auth::PrivateKey { .. } if !accepts(&allowed, MethodKind::PublicKey) => {
                return Err(not_accepted(MethodKind::PublicKey, &allowed));
            }
            Auth::PrivateKey { pem, passphrase, .. } => self.public_key(pem, passphrase.as_deref()).await?,
        };

        // 多重认证（OpenSSH 的 AuthenticationMethods）：通过一步后服务器还要别的，接着走
        for _ in 0..MAX_STEPS {
            let remaining = match step.result {
                AuthResult::Success => return Ok(()),
                AuthResult::Failure { partial_success: true, ref remaining_methods } => remaining_methods.clone(),
                AuthResult::Failure { ref remaining_methods, .. } => return Err(self.failed(&step, remaining_methods).await),
            };
            let after_key = step.method == MethodKind::PublicKey;
            step = match password {
                // 私钥过了，服务器还要密码（AuthenticationMethods publickey,password）
                Some(password) if after_key && remaining.contains(&MethodKind::Password) => self.password(password).await?,
                // 最常见的二次验证：私钥或密码之后问验证码
                _ if remaining.contains(&MethodKind::KeyboardInteractive) => self.keyboard_interactive(password, key_auth).await?,
                None if after_key && remaining.contains(&MethodKind::Password) => return Err(Error::KeyNeedsPassword),
                _ => return Err(more_required(step.method, &remaining)),
            };
        }
        Err(Error::AuthUnsupported("服务器要求的认证步骤过多，已中止连接".into()))
    }

    async fn password(&mut self, password: &str) -> Result<Step> {
        let result = self.clock.server(self.handle.authenticate_password(self.user, password)).await?;
        Ok(Step::new(result, MethodKind::Password))
    }

    async fn public_key(&mut self, pem: &str, passphrase: Option<&str>) -> Result<Step> {
        let key = keys::decode_for_login(pem, passphrase).map_err(Error::Key)?;
        self.key = Some(key.algorithm());
        // 只有 RSA 私钥要挑签名用的哈希（rsa-sha2-512 / 256 还是老的 ssh-rsa）。russh 查的时候服务器没发
        // server-sig-algs 会干等 1 秒（Dropbear 2019.78 就不发），别的私钥用不着问
        let hash = if needs_rsa_hash(&key) {
            self.clock.server(self.handle.best_supported_rsa_hash()).await?.flatten()
        } else {
            None
        };
        let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        let result = self.clock.server(self.handle.authenticate_publickey(self.user, key)).await?;
        Ok(Step::new(result, MethodKind::PublicKey))
    }

    /// 键盘交互（RFC 4256）：服务器问几轮就答几轮。像密码的提示用 `password` 自动回答一次，
    /// 其余的交给界面问用户。`key_auth`：认证配置是私钥（没有密码时报 [`Error::KeyNeedsPassword`]）
    async fn keyboard_interactive(&mut self, password: Option<&str>, key_auth: bool) -> Result<Step> {
        let mut step = Step::new(AuthResult::Success, MethodKind::KeyboardInteractive);
        let mut reply = self
            .clock
            .server(self.handle.authenticate_keyboard_interactive_start(self.user, None::<String>))
            .await?;
        for _ in 0..MAX_KBD_ROUNDS {
            let (name, instructions, prompts) = match reply {
                KeyboardInteractiveAuthResponse::Success => return Ok(step),
                KeyboardInteractiveAuthResponse::Failure { remaining_methods, partial_success } => {
                    step.result = AuthResult::Failure { remaining_methods, partial_success };
                    return Ok(step);
                }
                KeyboardInteractiveAuthResponse::InfoRequest { name, instructions, prompts } => (name, instructions, prompts),
            };
            if prompts.len() > MAX_PROMPTS {
                return Err(Error::AuthUnsupported("服务器一次要求输入的信息过多，已中止连接".into()));
            }
            let password_prompt = is_password_prompt(&prompts);
            let answers = match password {
                // RFC 4256 3.4 节：没有提示的一轮也要回一个空的回答
                _ if prompts.is_empty() => Vec::new(),
                Some(password) if password_prompt && !step.auto_answered => {
                    step.auto_answered = true;
                    vec![password.to_owned()]
                }
                // 没有密码：交给界面按“要密码”的流程问（能记住密码），拿到后重连。已经问过用户别的了就不中途停下
                None if password_prompt && !step.asked_user => {
                    return Err(if key_auth { Error::KeyNeedsPassword } else { Error::AuthFailed(AuthFailure::PasswordRequired) });
                }
                // 同一次里又问密码，不拿同一个密码反复去试，交给用户
                _ => {
                    step.asked_user = true;
                    self.ask(&name, &instructions, &prompts).await?.take()
                }
            };
            reply = self.clock.server(self.handle.authenticate_keyboard_interactive_respond(answers)).await?;
        }
        Err(Error::AuthUnsupported("服务器的验证步骤过多，已中止连接".into()))
    }

    /// 把提问交给界面，等回答。等用户的时间不算进认证的时限，另有 [`ConnectConfig::prompt_timeout`]
    async fn ask(&self, name: &str, instructions: &str, prompts: &[Prompt]) -> Result<KbdAnswers> {
        let Some(prompter) = &self.cfg.prompter else {
            return Err(Error::AuthUnsupported(
                "服务器要求键盘交互认证（常用于二次验证），当前连接无法输入验证信息".into(),
            ));
        };
        let request = KbdRequest {
            name: text::untrusted_multiline(name, 200),
            instructions: text::untrusted_multiline(instructions, 2000),
            prompts: prompts
                .iter()
                .map(|p| KbdPrompt { prompt: text::untrusted_multiline(&p.prompt, 300), echo: p.echo })
                .collect(),
        };
        // 收问题的那头已经不在了（界面关了），等不到回答
        let Some(rx) = prompter.ask(request) else { return Err(Error::AuthCancelled) };
        let answers = match timeout(self.cfg.prompt_timeout, rx).await {
            Some(Ok(Some(answers))) => answers,
            Some(_) => return Err(Error::AuthCancelled),
            None => {
                return Err(Error::Timeout(format!(
                    "{}内未输入验证信息，已取消连接",
                    describe_wait(self.cfg.prompt_timeout)
                )));
            }
        };
        if answers.len() != prompts.len() {
            return Err(Error::AuthUnsupported("回答的数量与服务器的提示不一致，已中止连接".into()));
        }
        Ok(answers)
    }

    /// 认证没通过（不是部分成功）时说明是哪一项不对
    async fn failed(&mut self, step: &Step, remaining: &MethodSet) -> Error {
        // 服务器在回答之前就断开时 russh 也报“失败”（可用方式为空），不能说成密码不对。
        // 正常的失败回答总会列出还能用的方式，回完再断开（超过尝试次数）的照样算密码不对
        // 报成“连接已断开”，由 Connection::connect 换成带步骤的说明
        if remaining.is_empty() && self.handle.is_closed() {
            return Error::Ssh(russh::Error::Disconnect);
        }
        match step.method {
            MethodKind::Password => Error::AuthFailed(AuthFailure::Password),
            MethodKind::KeyboardInteractive if step.asked_user => Error::AuthFailed(AuthFailure::Verification),
            MethodKind::KeyboardInteractive if step.auto_answered => Error::AuthFailed(AuthFailure::Password),
            MethodKind::KeyboardInteractive => Error::AuthUnsupported("服务器不接受键盘交互认证".into()),
            _ => Error::AuthFailed(self.key_failure().await),
        }
    }

    /// 私钥被拒的说明，见 [`key_failure`]。服务器的软件认不出来时，再看它发没发 server-sig-algs：
    /// 较新的实现（russh、Go、AsyncSSH、libssh 等）都发，也都认 Ed25519、ECDSA，不必提；不发的多是老旧的、
    /// 网络设备和嵌入式系统上的，才提一句可能不认这种私钥。没发时 russh 要等 1 秒才确定，只在这种情况下多等
    async fn key_failure(&mut self) -> AuthFailure {
        let failure = key_failure(self.key.as_ref(), self.server);
        if matches!(failure, AuthFailure::KeyTypeMaybe { .. })
            && matches!(self.clock.server(self.handle.best_supported_rsa_hash()).await, Ok(Some(_)))
        {
            return AuthFailure::Key;
        }
        failure
    }
}

fn needs_rsa_hash(key: &PrivateKey) -> bool {
    key.algorithm().is_rsa()
}

/// 私钥被拒时说得具体些：老服务器（Dropbear 2020.79 以前、OpenSSH 6.5 以前）不认 Ed25519，
/// 不说清楚用户会以为是钥匙配错了。服务器的软件认不出来时只提一句可能（[`Authenticator::key_failure`] 还会再筛）
fn key_failure(key: Option<&Algorithm>, server: Option<Software>) -> AuthFailure {
    let name = match key {
        Some(Algorithm::Ed25519) => "Ed25519",
        Some(Algorithm::Ecdsa { .. }) => "ECDSA",
        _ => return AuthFailure::Key,
    };
    let key = key.unwrap();
    let ecdsa = Algorithm::Ecdsa { curve: russh::keys::EcdsaCurve::NistP256 };
    match server {
        Some(s) if s.accepts(key) => AuthFailure::Key,
        Some(s) => {
            let instead = if name == "Ed25519" && s.accepts(&ecdsa) { "RSA 或 ECDSA" } else { "RSA" };
            AuthFailure::KeyType { key: name, server: s.label(), instead }
        }
        None => AuthFailure::KeyTypeMaybe { key: name, instead: if name == "Ed25519" { "RSA 或 ECDSA" } else { "RSA" } },
    }
}

/// 像不像在问登录密码：只有一个提示、不回显、文字里有 password 或「密码」。
/// 一次性密码（pam_oath 的 `One-time password (OATH)`）、验证码不算，不能拿登录密码去答
fn is_password_prompt(prompts: &[Prompt]) -> bool {
    let [p] = prompts else { return false };
    if p.echo {
        return false;
    }
    let t = p.prompt.to_lowercase();
    (t.contains("password") || t.contains("密码"))
        && !["one-time", "one time", "otp", "一次性", "验证码"].iter().any(|w| t.contains(w))
}

/// 120 → "2 分钟"，45 → "45 秒"
fn describe_wait(d: Duration) -> String {
    let secs = d.as_secs();
    if secs >= 60 && secs.is_multiple_of(60) { format!("{} 分钟", secs / 60) } else { format!("{secs} 秒") }
}

/// 服务器在 none 那一步给的可用方式里有没有 `m`。没给（空列表）时当作不知道，照样试
fn accepts(allowed: &MethodSet, m: MethodKind) -> bool {
    allowed.is_empty() || allowed.contains(&m)
}

/// 服务器列出的方式，去掉 none
fn offered(set: &MethodSet) -> Vec<MethodKind> {
    set.iter().copied().filter(|m| *m != MethodKind::None).collect()
}

fn names(methods: &[MethodKind], sep: &str) -> String {
    methods.iter().map(|m| text::method_name(*m)).collect::<Vec<_>>().join(sep)
}

/// 服务器不接受 `tried` 这种方式
fn not_accepted(tried: MethodKind, allowed: &MethodSet) -> Error {
    let what = if tried == MethodKind::Password { "密码" } else { "私钥" };
    Error::AuthUnsupported(format!("服务器不接受{what}登录，仅允许：{}", names(&offered(allowed), "、")))
}

/// `used` 通过了，服务器还要别的、而我们给不了（多重认证）
fn more_required(used: MethodKind, remaining: &MethodSet) -> Error {
    let done = match used {
        MethodKind::Password => "密码",
        MethodKind::PublicKey => "私钥",
        _ => "键盘交互",
    };
    Error::AuthUnsupported(format!(
        "已通过{done}验证，服务器还要求{}认证，EverShell 暂不支持这种多重认证",
        names(&offered(remaining), "或")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(text: &str, echo: bool) -> Prompt {
        Prompt { prompt: text.into(), echo }
    }

    #[test]
    fn password_prompts() {
        assert!(is_password_prompt(&[prompt("Password: ", false)]));
        assert!(is_password_prompt(&[prompt("tester@host's PASSWORD:", false)]));
        assert!(is_password_prompt(&[prompt("密码：", false)]));
        // 回显的、不止一个提示的、一次性密码、验证码都不算
        assert!(!is_password_prompt(&[prompt("Password: ", true)]));
        assert!(!is_password_prompt(&[prompt("Password: ", false), prompt("Code: ", false)]));
        assert!(!is_password_prompt(&[prompt("One-time password (OATH) for `tester': ", false)]));
        assert!(!is_password_prompt(&[prompt("OTP password:", false)]));
        assert!(!is_password_prompt(&[prompt("Verification code: ", false)]));
        assert!(!is_password_prompt(&[prompt("动态密码（一次性）：", false)]));
        assert!(!is_password_prompt(&[]));
    }

    #[test]
    fn answers_debug_free_and_zeroed() {
        let mut a = KbdAnswers::new(vec!["123456".into()]);
        assert_eq!(a.len(), 1);
        let taken = a.take();
        assert_eq!(taken, ["123456"]);
        assert!(a.is_empty());
        assert_eq!(format!("{:?}", Prompter::new().0), "Prompter(..)");
    }

    #[test]
    fn only_rsa_keys_ask_for_the_signature_hash() {
        use russh::keys::ssh_key::private::{Ed25519Keypair, KeypairData, RsaKeypair};
        let ed = PrivateKey::new(KeypairData::from(Ed25519Keypair::from_seed(&[7; 32])), "").unwrap();
        assert!(!needs_rsa_hash(&ed));
        let rsa = PrivateKey::new(KeypairData::from(RsaKeypair::random(&mut rand::rng(), 2048).unwrap()), "").unwrap();
        assert!(needs_rsa_hash(&rsa));
    }

    #[test]
    fn rejected_key_explains_old_servers() {
        let ed = Algorithm::Ed25519;
        let ecdsa = Algorithm::Ecdsa { curve: russh::keys::EcdsaCurve::NistP256 };
        let rsa = Algorithm::Rsa { hash: None };
        let old_dropbear = Software::parse("SSH-2.0-dropbear_2019.78");
        assert_eq!(
            Error::AuthFailed(key_failure(Some(&ed), old_dropbear)).to_string(),
            "认证失败：服务器（Dropbear 2019.78）不支持 Ed25519 私钥，请改用 RSA 或 ECDSA 私钥"
        );
        assert_eq!(
            key_failure(Some(&ecdsa), Software::parse("SSH-2.0-dropbear_2012.55")),
            AuthFailure::KeyType { key: "ECDSA", server: "Dropbear 2012.55".into(), instead: "RSA" }
        );
        // OpenSSH 6.0 认 ECDSA、不认 Ed25519
        assert_eq!(
            key_failure(Some(&ed), Software::parse("SSH-2.0-OpenSSH_6.0p1 Debian-4+deb7u2")),
            AuthFailure::KeyType { key: "Ed25519", server: "OpenSSH 6.0".into(), instead: "RSA 或 ECDSA" }
        );
        // 认得的私钥被拒、RSA 私钥被拒、没试私钥：照旧
        assert_eq!(key_failure(Some(&ed), Software::parse("SSH-2.0-OpenSSH_9.6p1")), AuthFailure::Key);
        assert_eq!(key_failure(Some(&ed), Software::parse("SSH-2.0-dropbear_2020.79")), AuthFailure::Key);
        assert_eq!(key_failure(Some(&rsa), old_dropbear), AuthFailure::Key);
        assert_eq!(key_failure(None, old_dropbear), AuthFailure::Key);
        // 认不出的服务器只提一句可能
        assert_eq!(
            Error::AuthFailed(key_failure(Some(&ed), Software::parse("SSH-2.0-HUAWEI-1.5"))).to_string(),
            "认证失败：服务器不接受该私钥，或用户名不正确。部分旧服务器不支持 Ed25519 私钥，如确认私钥已添加到服务器，请改用 RSA 或 ECDSA 私钥"
        );
    }

    #[test]
    fn wait_text() {
        assert_eq!(describe_wait(Duration::from_secs(120)), "2 分钟");
        assert_eq!(describe_wait(Duration::from_secs(45)), "45 秒");
    }
}
