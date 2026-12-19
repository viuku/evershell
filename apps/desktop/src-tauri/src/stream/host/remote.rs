//! 控制通道（hp-control，主控端一侧是 `airhand_ctl::ControlClient`）在桌面端的两种用法：
//!
//! - **连着时查、改那台电脑显示器的缩放和分辨率**（[`RemoteControl`]，界面的 `StreamSession.remoteDisplay` /
//!   `setRemoteDisplay`）：每条连上的会话一个。被控端只在「这台设备的会话正在进行」时接受改动，会话刚建立、
//!   还没确认握手那一刻发的改动会被回 `no-session`：界面在连接兑现（已经收到第一帧）以后才调，这里遇到 `no-session`
//!   再隔 0.5 秒重试两次。断开后由被控端自己还原，这里不管。
//! - **撤销本机的授权**（[`revoke_self`]，界面的 `StreamPlatform.revokeSelf`）。
//!
//! 鉴权用凭据里的本机身份私钥、被控端公钥，TLS 钉住凭据里的中继证书指纹（都在 `ControlClient::connect` 里）。
//! 被控端回的文字（`Response::Error` 的 `message`）只进日志的种类，不给界面。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airhand_ctl::control::{Display, Mode, Request, Response, codes};
use airhand_ctl::{ControlClient, ControlFailure, Identity};
use serde::{Deserialize, Serialize};

use super::{Credential, lock};

/// 一条请求最多等多久
const CALL_WAIT: Duration = Duration::from_secs(8);
/// 遇到 `no-session` 时隔多久重试、最多重试几次
const NO_SESSION_RETRY: Duration = Duration::from_millis(500);
const NO_SESSION_TRIES: u32 = 3;
/// 缩放的合理范围（百分比）
const SCALE_MIN: u32 = 100;
const SCALE_MAX: u32 = 500;
/// 分辨率的合理范围
const SIZE_MIN: u32 = 320;
const SIZE_MAX: u32 = 16_384;

/// 界面的 `StreamRemoteDisplay`
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RemoteDisplay {
    pub scale: u32,
    pub scales: Vec<u32>,
    pub width: u32,
    pub height: u32,
    pub native: Size,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Size {
    pub width: u32,
    pub height: u32,
}

/// 界面的 `StreamRemoteDisplayChange`：只给要改的项；`resolution` 为 null 表示还原成连接前的分辨率
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Default)]
pub struct RemoteDisplayChange {
    #[serde(default)]
    pub scale: Option<u32>,
    /// 没有这一项：不改；null：还原；有值：改成它
    #[serde(default, deserialize_with = "present")]
    pub resolution: Option<Option<Size>>,
}

/// 区分「没有这一项」和「这一项是 null」
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<Size>>, D::Error> {
    Option::<Size>::deserialize(d).map(Some)
}

/// 控制通道连不上、对方拒绝时给界面的话
pub fn failure_text(f: &ControlFailure) -> &'static str {
    match f {
        ControlFailure::Denied => "该计算机已撤销本机的授权",
        ControlFailure::NotSupported => "该计算机上的高性能组件不支持此操作，请更新后重试",
        ControlFailure::Version(_) => "该计算机上的高性能组件与本机版本不一致，请更新后重试",
        ControlFailure::PeerNotVerified => "无法确认该计算机的身份",
        ControlFailure::Protocol => "高性能组件返回的数据不正确",
        ControlFailure::InvalidInput(_) => "高性能模式的凭据已损坏",
        ControlFailure::Unreachable(_) | ControlFailure::Interrupted | ControlFailure::Timeout => "无法连接该计算机上的高性能组件",
    }
}

/// 被控端回的错误种类给界面的话
pub fn code_text(code: &str) -> &'static str {
    match code {
        codes::NO_SESSION => "远程会话尚未就绪，请稍后重试",
        codes::UNSUPPORTED => "该计算机的显示器不支持所选的设置",
        codes::NO_DISPLAY => "未找到该计算机的显示器",
        codes::NO_USER => "该计算机尚未登录 Windows，暂时无法调整缩放",
        codes::UNAVAILABLE => "高性能组件暂时无法处理该请求，请稍后重试",
        _ => "该计算机未能完成显示设置的更改",
    }
}

fn failure_kind(f: &ControlFailure) -> &'static str {
    match f {
        ControlFailure::Denied => "被拒绝",
        ControlFailure::NotSupported => "对方不支持",
        ControlFailure::Version(_) => "版本不一致",
        ControlFailure::PeerNotVerified => "对方身份不符",
        ControlFailure::Protocol => "数据不合规",
        ControlFailure::InvalidInput(_) => "参数不对",
        ControlFailure::Unreachable(_) => "连不上",
        ControlFailure::Interrupted => "中断",
        ControlFailure::Timeout => "超时",
    }
}

/// 解析被控端地址（取第一个）
async fn resolve(host: &str, port: u16) -> Result<SocketAddr, ControlFailure> {
    let h = super::bare_host(host);
    tokio::net::lookup_host((h, port))
        .await
        .map_err(|e| ControlFailure::Unreachable(e.kind().to_string()))?
        .next()
        .ok_or_else(|| ControlFailure::Unreachable("无法解析地址".into()))
}

/// 按凭据连控制通道并鉴权
pub async fn connect(host: &str, cred: &Credential) -> Result<ControlClient, ControlFailure> {
    let identity = Identity::from_private_hex(&cred.identity).map_err(|_| ControlFailure::InvalidInput("身份私钥"))?;
    let addr = resolve(host, cred.port).await?;
    ControlClient::connect(addr, &cred.relay_fingerprint, &cred.host_key, &identity).await
}

/// 请那台电脑撤销本机的授权。对方已经不认识本机（之前撤销过）也算成功：结果一样
pub async fn revoke_self(host: &str, cred: &Credential) -> Result<(), String> {
    let mut client = match connect(host, cred).await {
        Ok(c) => c,
        Err(ControlFailure::Denied) => return Ok(()),
        Err(e) => {
            log::info!("高性能模式：撤销授权时连不上控制通道（{}）", failure_kind(&e));
            return Err(failure_text(&e).into());
        }
    };
    let r = client.call(&Request::RevokeSelf, CALL_WAIT).await;
    client.close().await;
    match r {
        Ok(Response::Done) => {
            log::info!("高性能模式：已请远程计算机撤销本机的授权");
            Ok(())
        }
        Ok(Response::Error { code, .. }) => {
            log::info!("高性能模式：撤销授权被回绝（{code}）");
            Err("该计算机未能撤销本机的授权".into())
        }
        Ok(_) => Err(failure_text(&ControlFailure::Protocol).into()),
        Err(e) => {
            log::info!("高性能模式：撤销授权失败（{}）", failure_kind(&e));
            Err(failure_text(&e).into())
        }
    }
}

/// 选哪块显示器：主显示器，没有标主显示器时第一块
pub fn pick(displays: &[Display]) -> Option<&Display> {
    displays.iter().find(|d| d.primary).or_else(|| displays.first())
}

/// 一次连接的「连接前原来的分辨率」：每块显示器第一次看到「不是我们改的」时记下（同一次运行里跨重连保留）
pub type Natives = Arc<Mutex<HashMap<String, Mode>>>;

/// 被控端的显示器换成界面的形状。缩放读不到（停在登录界面）时写 100、可选为空（界面不让选）
pub fn to_remote(d: &Display, natives: &Natives, key: &str) -> RemoteDisplay {
    let slot = format!("{key}|{}", d.id);
    let native = {
        let mut map = lock(natives);
        if !d.changed {
            map.insert(slot.clone(), d.current.clone());
        }
        map.get(&slot).cloned().unwrap_or_else(|| d.current.clone())
    };
    let (scale, scales) = match &d.scale {
        Some(s) => (s.current, s.options.clone()),
        None => (100, Vec::new()),
    };
    RemoteDisplay { scale, scales, width: d.current.width, height: d.current.height, native: Size { width: native.width, height: native.height } }
}

/// 一条连上的会话的控制通道。第一次用时才连，断了重连一次
pub struct RemoteControl {
    host: String,
    cred: Box<Credential>,
    /// 区分「连接前原来的分辨率」用的键（地址、指纹、本机公钥）
    key: String,
    natives: Natives,
    client: tokio::sync::Mutex<Option<ControlClient>>,
}

impl RemoteControl {
    pub fn new(host: &str, cred: &Credential, key: String, natives: Natives) -> Self {
        Self { host: host.to_string(), cred: Box::new(cred.clone()), key, natives, client: tokio::sync::Mutex::new(None) }
    }

    /// 发一条请求。通道断了（空闲太久、对方重启）重连再发一次
    async fn call(&self, req: &Request) -> Result<Response, String> {
        let mut slot = self.client.lock().await;
        for attempt in 0..2 {
            if slot.is_none() {
                match connect(&self.host, &self.cred).await {
                    Ok(c) => *slot = Some(c),
                    Err(e) => {
                        log::info!("高性能模式：控制通道连不上（{}）", failure_kind(&e));
                        return Err(failure_text(&e).into());
                    }
                }
            }
            let client = slot.as_mut().expect("刚连上");
            match client.call(req, CALL_WAIT).await {
                Ok(r) => return Ok(r),
                Err(e) => {
                    *slot = None;
                    let again = attempt == 0 && matches!(e, ControlFailure::Interrupted | ControlFailure::Protocol | ControlFailure::Timeout);
                    if !again {
                        log::info!("高性能模式：控制通道的请求失败（{}）", failure_kind(&e));
                        return Err(failure_text(&e).into());
                    }
                }
            }
        }
        Err(failure_text(&ControlFailure::Interrupted).into())
    }

    /// 改动类的请求：`no-session` 时隔一会儿重试（会话刚建立时被控端还没记下这台设备的会话）
    async fn change(&self, req: &Request) -> Result<(), String> {
        for attempt in 0..NO_SESSION_TRIES {
            match self.call(req).await? {
                Response::Done => return Ok(()),
                Response::Error { code, .. } if code == codes::NO_SESSION && attempt + 1 < NO_SESSION_TRIES => {
                    tokio::time::sleep(NO_SESSION_RETRY).await;
                }
                Response::Error { code, .. } => {
                    log::info!("高性能模式：改显示设置被回绝（{code}）");
                    return Err(code_text(&code).into());
                }
                _ => return Err(failure_text(&ControlFailure::Protocol).into()),
            }
        }
        Err(code_text(codes::NO_SESSION).into())
    }

    async fn display(&self) -> Result<Display, String> {
        match self.call(&Request::Displays).await? {
            Response::Displays(list) => pick(&list).cloned().ok_or_else(|| code_text(codes::NO_DISPLAY).into()),
            Response::Error { code, .. } => Err(code_text(&code).into()),
            _ => Err(failure_text(&ControlFailure::Protocol).into()),
        }
    }

    /// 那台显示器现在的缩放、分辨率
    pub async fn remote_display(&self) -> Result<RemoteDisplay, String> {
        let d = self.display().await?;
        Ok(to_remote(&d, &self.natives, &self.key))
    }

    /// 临时改缩放、分辨率（只给要改的项），兑现改完的现状
    pub async fn set_remote_display(&self, change: &RemoteDisplayChange) -> Result<RemoteDisplay, String> {
        if let Some(scale) = change.scale
            && !(SCALE_MIN..=SCALE_MAX).contains(&scale)
        {
            return Err("缩放不正确".into());
        }
        if let Some(Some(size)) = change.resolution
            && !((SIZE_MIN..=SIZE_MAX).contains(&size.width) && (SIZE_MIN..=SIZE_MAX).contains(&size.height))
        {
            return Err("分辨率不正确".into());
        }
        let d = self.display().await?;
        // 先改分辨率再改缩放：分辨率变了 Windows 可能重新挑推荐缩放
        match change.resolution {
            None => {}
            Some(Some(size)) => {
                if size.width != d.current.width || size.height != d.current.height {
                    self.change(&Request::SetMode { display: d.id.clone(), width: size.width, height: size.height }).await?;
                }
            }
            Some(None) => {
                let native = to_remote(&d, &self.natives, &self.key).native;
                if native.width != d.current.width || native.height != d.current.height {
                    self.change(&Request::SetMode { display: d.id.clone(), width: native.width, height: native.height }).await?;
                }
            }
        }
        if let Some(scale) = change.scale
            && d.scale.as_ref().is_none_or(|s| s.current != scale || change.resolution.is_some())
        {
            self.change(&Request::SetScale { display: d.id.clone(), percent: scale }).await?;
        }
        self.remote_display().await
    }

    /// 会话结束：关掉控制通道（被控端自己在断开后还原显示设置）
    pub async fn close(&self) {
        if let Some(c) = self.client.lock().await.take() {
            c.close().await;
        }
    }
}
