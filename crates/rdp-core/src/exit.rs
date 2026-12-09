//! 会话为什么结束，以及该不该自动重连。
//!
//! 只有网络类断开才自动重连：密码错、证书变、被别人登录挤下线、用户自己关，重连都没用，
//! 有的还会让服务器把客户端当成攻击（docs/specs/remote-desktop.md「断开与重连」）。

use std::io;

use ironrdp_pdu::rdp::server_error_info::{ErrorInfo, ProtocolIndependentCode};
use ironrdp_session::GracefulDisconnectReason;
use serde::Serialize;

use crate::untrusted;

/// 服务器给的断开原因最多留这么多个字符
const REASON_MAX: usize = 200;

/// 认得出的服务器断开原因和对应的说明（前端显示成「连接已断开」加这句）
const KNOWN_REASONS: [(ProtocolIndependentCode, &str); 12] = [
    (ProtocolIndependentCode::DisconnectedByOtherconnection, "该会话已在其他连接中登录"),
    (ProtocolIndependentCode::RpcInitiatedDisconnect, "会话已被管理员断开"),
    (ProtocolIndependentCode::RpcInitiatedLogoff, "会话已被管理员注销"),
    (ProtocolIndependentCode::RpcInitiatedDisconnectByuser, "会话已在远程计算机上断开"),
    (ProtocolIndependentCode::LogoffByUser, "已在远程计算机上注销"),
    (ProtocolIndependentCode::IdleTimeout, "空闲时间超过服务器限制"),
    (ProtocolIndependentCode::LogonTimeout, "会话时长超过服务器限制"),
    (ProtocolIndependentCode::ServerShutdown, "远程计算机正在关机"),
    (ProtocolIndependentCode::ServerReboot, "远程计算机正在重新启动"),
    (ProtocolIndependentCode::ServerDeniedConnection, "服务器拒绝连接"),
    (ProtocolIndependentCode::ServerInsufficientPrivileges, "该用户无权远程登录"),
    (ProtocolIndependentCode::OutOfMemory, "远程计算机内存不足"),
];

/// 会话结束的类别
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExitKind {
    /// 用户关的（关标签、断开按钮）
    Closed,
    /// 网络断了、连接被重置、读写出错
    Network,
    /// 服务器主动断开：被别人登录挤下线、管理员断开、注销、空闲超时、关机
    Server,
    /// 用户名或密码不正确
    Auth,
    /// 协议出错、服务器发来看不懂的数据、不支持的功能
    Protocol,
}

/// 会话结束的结果。`message` 是给人看的中文说明，服务器给的部分已清洗
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Exit {
    pub kind: ExitKind,
    pub message: Option<String>,
}

impl Exit {
    /// 该不该自动重连：只有网络类的才重连
    pub fn retryable(&self) -> bool {
        self.kind == ExitKind::Network
    }

    fn with(kind: ExitKind, message: impl Into<String>) -> Self {
        Self { kind, message: Some(message.into()) }
    }
}

/// 服务器发来的断开原因。`closing` 表示用户已经要求关闭
pub(crate) fn from_disconnect(reason: &GracefulDisconnectReason, closing: bool) -> Exit {
    match reason {
        GracefulDisconnectReason::UserInitiated if closing => Exit { kind: ExitKind::Closed, message: None },
        // 我们没要求断开，服务器却按“用户要求”收尾：xrdp 在远程注销后就这样
        GracefulDisconnectReason::UserInitiated => Exit::with(ExitKind::Server, "远程会话已结束"),
        GracefulDisconnectReason::ServerInitiated => Exit::with(ExitKind::Server, "服务器断开连接"),
        // IronRDP 只给出英文描述，按描述认回原因码
        GracefulDisconnectReason::Other(text) => {
            let known = KNOWN_REASONS
                .iter()
                .find(|(code, _)| ErrorInfo::ProtocolIndependentCode(*code).description() == *text);
            match known {
                Some((_, message)) => Exit::with(ExitKind::Server, *message),
                None => Exit::with(ExitKind::Server, format!("服务器断开连接：{}", untrusted(text, REASON_MAX))),
            }
        }
    }
}

/// 读写字节流出错
pub(crate) fn from_io(err: &io::Error) -> Exit {
    match err.kind() {
        // 收到的数据拼不成 PDU：对方发的不是 RDP，重连也一样
        io::ErrorKind::InvalidData => {
            Exit::with(ExitKind::Protocol, format!("无法处理服务器发来的数据：{}", untrusted(&err.to_string(), REASON_MAX)))
        }
        io::ErrorKind::UnexpectedEof => Exit::with(ExitKind::Network, "服务器意外关闭连接"),
        _ => Exit::with(ExitKind::Network, format!("网络连接中断：{}", untrusted(&err.to_string(), REASON_MAX))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ironrdp_pdu::rdp::server_error_info::{ErrorInfo, ProtocolIndependentCode};

    fn exit(kind: ExitKind) -> Exit {
        Exit { kind, message: None }
    }

    fn info(code: ProtocolIndependentCode) -> GracefulDisconnectReason {
        GracefulDisconnectReason::Other(ErrorInfo::ProtocolIndependentCode(code).description())
    }

    #[test]
    fn only_network_is_retryable() {
        assert!(exit(ExitKind::Network).retryable());
        for kind in [ExitKind::Closed, ExitKind::Server, ExitKind::Auth, ExitKind::Protocol] {
            assert!(!exit(kind).retryable(), "{kind:?}");
        }
    }

    #[test]
    fn server_reasons_get_chinese_text_and_are_not_retried() {
        let kicked = from_disconnect(&info(ProtocolIndependentCode::DisconnectedByOtherconnection), false);
        assert_eq!(kicked.kind, ExitKind::Server);
        assert_eq!(kicked.message.as_deref(), Some("该会话已在其他连接中登录"));
        assert!(!kicked.retryable());

        for (code, text) in [
            (ProtocolIndependentCode::RpcInitiatedDisconnect, "会话已被管理员断开"),
            (ProtocolIndependentCode::RpcInitiatedLogoff, "会话已被管理员注销"),
            (ProtocolIndependentCode::LogoffByUser, "已在远程计算机上注销"),
            (ProtocolIndependentCode::IdleTimeout, "空闲时间超过服务器限制"),
        ] {
            let e = from_disconnect(&info(code), false);
            assert_eq!((e.kind, e.message.as_deref()), (ExitKind::Server, Some(text)), "{code:?}");
        }
    }

    #[test]
    fn unknown_reason_is_cleaned() {
        let e = from_disconnect(&GracefulDisconnectReason::Other("bye\x1b[2J\u{202E}".into()), false);
        assert_eq!(e.kind, ExitKind::Server);
        assert_eq!(e.message.as_deref(), Some("服务器断开连接：bye\\u{1b}[2J\\u{202e}"));
    }

    #[test]
    fn user_initiated_is_closed_only_when_we_asked() {
        assert_eq!(from_disconnect(&GracefulDisconnectReason::UserInitiated, true), exit(ExitKind::Closed));
        assert_eq!(from_disconnect(&GracefulDisconnectReason::UserInitiated, false).kind, ExitKind::Server);
        assert_eq!(from_disconnect(&GracefulDisconnectReason::ServerInitiated, false).kind, ExitKind::Server);
    }

    #[test]
    fn io_errors() {
        let eof = from_io(&io::Error::new(io::ErrorKind::UnexpectedEof, "not enough bytes"));
        assert_eq!(eof.kind, ExitKind::Network);
        assert!(eof.retryable());
        assert_eq!(from_io(&io::Error::from(io::ErrorKind::ConnectionReset)).kind, ExitKind::Network);
        assert_eq!(from_io(&io::Error::new(io::ErrorKind::InvalidData, "bad pdu")).kind, ExitKind::Protocol);
    }

    #[test]
    fn serializes_for_the_frontend() {
        let e = Exit { kind: ExitKind::Network, message: Some("x".into()) };
        assert_eq!(serde_json::to_string(&e).unwrap(), r#"{"kind":"network","message":"x"}"#);
    }
}
