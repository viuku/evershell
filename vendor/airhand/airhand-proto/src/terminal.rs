//! 远程终端：**不传画面**，在被控端开一个终端（伪终端里跑着本机用户的 shell），输入输出都走控制通道。
//! 只想在对方电脑上跑命令行程序（`pi`、`claude`、`codex`、编译……）时不用编码、传输整个桌面。
//!
//! # 终端会话
//!
//! 控制端在握手的介绍里说这是一个终端会话（[`crate::handshake::SessionMode::Terminal`]）：被控端不采集画面和声音，
//! 不发显示器、光标这些，只发 [`crate::session::HostMsg::Hello`] 和终端的消息。被控端不提供终端（平台不支持、本机用户
//! 关掉了"允许远程终端"）时在握手的决定里拒绝（[`crate::handshake::Refusal::TerminalUnavailable`]），控制端显示原因，
//! 不自动重连。认证和桌面会话一样：配对过的、输对了配对码的控制端才进得来。
//!
//! 终端里的程序以被控端**登录的用户**的身份运行（Windows 服务里的被控端是 SYSTEM：它以登录的用户的身份开一个助手进程，
//! 终端在助手里，见 `client/src-tauri/src/host/terminal/`）。没有人登录时开不了（[`TermError::NoUser`]）。
//!
//! # 消息
//!
//! 控制端 → 被控端是 [`TermRequest`]（包在 [`crate::session::ControllerMsg::Terminal`] 里），被控端 → 控制端是
//! [`TermEvent`]（包在 [`crate::session::HostMsg::Terminal`] 里）。都走控制通道：按键和回显都要快，直连通着时两条路
//! 各发一份、先到的算数。一个会话里可以开好几个终端（最多 [`MAX_TERMINALS`] 个），用控制端分配的 `id` 区分。
//!
//! * [`TermRequest::Open`]：开一个终端（终端的大小，或者接回断线前的那个），被控端回答 [`TermEvent::Opened`]
//!   或 [`TermEvent::Failed`]；
//! * [`TermRequest::Input`]：键盘输入、粘贴的文字（UTF-8 字节，原样写进伪终端；每条最多 [`MAX_INPUT`] 字节）；
//! * [`TermRequest::Resize`]：控制端的窗口大小变了；
//! * [`TermEvent::Output`]：终端的输出（原样的字节，每条最多 [`CHUNK`] 字节；一个 UTF-8 字符可能被拆在两条里）；
//! * [`TermRequest::DetachAll`]：断开本会话的终端，程序继续运行；[`TermRequest::Close`] 才结束指定终端。
//!   里面的程序自己退出了是 [`TermEvent::Exited`]。
//!
//! # 流量控制
//!
//! 输出按字节编号：[`TermEvent::Opened::offset`] 是接下来第一个字节的位置，之后一个字节一个字节往后数。控制端（界面）
//! 显示了多少就用 [`TermRequest::Ack`] 告诉被控端（累积的位置）。被控端发出去、还没确认的输出最多 [`WINDOW`] 字节：
//! 再多就不发了，也不再从伪终端读，终端里的程序写不进去就等着（和 SSH 的通道窗口一样）。所以 `cat` 一个大文件时
//! 输出不会在中转、控制端服务、界面的队列里越积越多，Ctrl+C 也马上起作用。
//!
//! # 断线重连
//!
//! 关标签、断开会话、控制端失联都不结束终端。被控端一直读输出，留着最近的 [`KEEP`] 字节（包括确认过的）。
//! 握手确认后被控端发 [`TermEvent::Available`]，只列出这个控制端已经断开的终端。新标签从位置 0 要最近的输出；
//! 保留了屏幕的控制端重连之后带着 [`TermEvent::Opened::token`]
//! 和自己收到了哪里（[`Resume`]）再 [`TermRequest::Open`]，就接回原来的终端，被控端从那个位置接着发（之前发了、
//! 控制端没收到的也在里面）。中间丢了一段（超过了 [`KEEP`]）时 `Opened::offset` 比要的晚，控制端知道丢了。
//! `token` 绑着控制端的身份，别的控制端拿不走。
//!
//! 结束终端、被控端的用户断开所有控制端、更换控制码、禁用远程终端或退出被控端时，终端结束。

use minicbor::{Decode, Encode};
use serde::{Deserialize, Serialize};

use crate::cbor::open_enum;

/// 一个会话最多同时开这么多个终端
pub const MAX_TERMINALS: usize = 8;
/// [`TermEvent::Output`] 一条最多这么多字节
pub const CHUNK: usize = 32 * 1024;
/// [`TermRequest::Input`] 一条最多这么多字节（长的粘贴由控制端分几条发）
pub const MAX_INPUT: usize = 16 * 1024;
/// 被控端发出去、控制端还没确认（[`TermRequest::Ack`]）的输出最多这么多字节（见模块说明的"流量控制"）
pub const WINDOW: u64 = 128 * 1024;
/// 断线期间被控端替一个终端最多留着这么多输出（多了丢掉最早的，见模块说明的"断线重连"）
pub const KEEP: usize = 1024 * 1024;

/// 终端的大小（字符数）。JSON（界面传来的）是 camelCase
#[derive(Encode, Decode, Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub struct TermSize {
    #[n(0)]
    pub cols: u16,
    #[n(1)]
    pub rows: u16,
}

impl TermSize {
    /// 范围校验：至少 1×1，不大得离谱
    pub fn sanitized(self) -> Self {
        Self {
            cols: self.cols.clamp(1, 1000),
            rows: self.rows.clamp(1, 500),
        }
    }
}

impl Default for TermSize {
    fn default() -> Self {
        Self { cols: 80, rows: 24 }
    }
}

/// 接回断线前的终端用的凭证（被控端随机生成，见 [`TermEvent::Opened::token`]）
pub type TermToken = [u8; 16];

/// 接回哪个终端、控制端收到了哪里（见模块说明的"断线重连"）
#[derive(Encode, Decode, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resume {
    #[cbor(n(0), with = "minicbor::bytes")]
    pub token: TermToken,
    /// 控制端收到的输出到了哪里（下一个要的字节的位置）
    #[n(1)]
    pub offset: u64,
}

/// 这个控制端可以接回的终端。`number` 是被控端分配的显示编号，不是接回凭证或会话内的 `id`。
#[derive(Encode, Decode, Debug, Clone, PartialEq, Eq)]
pub struct AvailableTerm {
    #[n(0)]
    pub number: u32,
    #[cbor(n(1), with = "minicbor::bytes")]
    pub token: TermToken,
}

/// 控制端 → 被控端（见模块说明）。变体的编号是线上的类型，不能改、不能复用
#[derive(Encode, Decode, Debug, Clone, PartialEq, Eq)]
pub enum TermRequest {
    /// 开一个终端：`id` 由控制端分配，一个会话里不重复。`resume`：接回断线前的那个，不开新的
    #[n(0)]
    Open {
        #[n(0)]
        id: u32,
        #[n(1)]
        size: TermSize,
        #[n(2)]
        resume: Option<Resume>,
    },
    /// 键盘输入、粘贴的文字（最多 [`MAX_INPUT`] 字节）
    #[n(1)]
    Input {
        #[n(0)]
        id: u32,
        #[cbor(n(1), with = "minicbor::bytes")]
        data: Vec<u8>,
    },
    /// 终端的大小变了
    #[n(2)]
    Resize {
        #[n(0)]
        id: u32,
        #[n(1)]
        size: TermSize,
    },
    /// 控制端显示了到 `offset` 为止的输出（累积，见模块说明的"流量控制"）
    #[n(3)]
    Ack {
        #[n(0)]
        id: u32,
        #[n(1)]
        offset: u64,
    },
    /// 关掉终端：结束里面的程序
    #[n(4)]
    Close {
        #[n(0)]
        id: u32,
    },
    /// 控制端即将断开，提前放开本会话所有终端（不必等连接超时）
    #[n(5)]
    DetachAll,
}

impl TermRequest {
    /// 针对哪个终端
    pub fn id(&self) -> Option<u32> {
        match self {
            TermRequest::Open { id, .. }
            | TermRequest::Input { id, .. }
            | TermRequest::Resize { id, .. }
            | TermRequest::Ack { id, .. }
            | TermRequest::Close { id } => Some(*id),
            TermRequest::DetachAll => None,
        }
    }
}

/// 被控端 → 控制端（见模块说明）。变体的编号是线上的类型，不能改、不能复用
#[derive(Encode, Decode, Debug, Clone, PartialEq, Eq)]
pub enum TermEvent {
    /// 开好了（或者接回来了，`resumed`）。`token`：断线重连之后接回它用的；`offset`：接下来的输出从第几个字节开始
    /// （新开的是 0；接回来的比控制端要的晚，说明中间丢了一段）
    #[n(0)]
    Opened {
        #[n(0)]
        id: u32,
        #[cbor(n(1), with = "minicbor::bytes")]
        token: TermToken,
        #[n(2)]
        offset: u64,
        #[n(3)]
        resumed: bool,
        /// 被控端上的显示编号
        #[n(4)]
        number: Option<u32>,
        /// 之前已经确认过的输出到哪里为止。新屏幕重放时不要再次回答里面的终端查询。
        #[n(5)]
        replay: Option<u64>,
    },
    /// 终端的输出（最多 [`CHUNK`] 字节）
    #[n(1)]
    Output {
        #[n(0)]
        id: u32,
        #[cbor(n(1), with = "minicbor::bytes")]
        data: Vec<u8>,
    },
    /// 终端里的程序退出了（输出都已经发完了）。`code`：退出码（被信号结束的、不知道的没有）
    #[n(2)]
    Exited {
        #[n(0)]
        id: u32,
        #[n(1)]
        code: Option<i32>,
    },
    /// 开不了、接不回来。`detail`：给排查问题用的技术信息（英文）
    #[n(3)]
    Failed {
        #[n(0)]
        id: u32,
        #[n(1)]
        error: TermError,
        #[n(2)]
        detail: Option<String>,
    },
    /// 终端会话确认握手之后发一次，没有可接回的终端也发
    #[n(4)]
    Available {
        #[n(0)]
        terminals: Vec<AvailableTerm>,
    },
}

open_enum! {
    /// 终端开不了的原因（控制端按自己的界面语言显示）。不认识的值当作开不了
    pub enum TermError {
        /// 这不是终端会话，或者被控端开不了终端
        Unavailable = 0 => "unavailable",
        /// 被控端没有登录的用户（例如停在登录界面）：终端要以登录的用户的身份运行
        NoUser = 1 => "noUser",
        /// 这个会话开的终端太多了（[`MAX_TERMINALS`]）
        TooMany = 2 => "tooMany",
        /// 要接回的终端已经不在了（里面的程序退出了、被控端重启过）
        Expired = 3 => "expired",
        /// 启动 shell 失败（detail 给出原因）
        SpawnFailed = 4 => "spawnFailed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_roundtrip() {
        let reqs = [
            TermRequest::Open {
                id: 1,
                size: TermSize {
                    cols: 120,
                    rows: 40,
                },
                resume: None,
            },
            TermRequest::Open {
                id: 2,
                size: TermSize::default(),
                resume: Some(Resume {
                    token: [7; 16],
                    offset: 1 << 40,
                }),
            },
            TermRequest::Input {
                id: 1,
                data: b"ls\r".to_vec(),
            },
            TermRequest::Resize {
                id: 1,
                size: TermSize { cols: 80, rows: 24 },
            },
            TermRequest::Ack { id: 1, offset: 99 },
            TermRequest::Close { id: 1 },
            TermRequest::DetachAll,
        ];
        for r in reqs {
            let back: TermRequest = minicbor::decode(&minicbor::to_vec(&r).unwrap()).unwrap();
            assert_eq!(back, r);
        }
        let events = [
            TermEvent::Opened {
                id: 1,
                token: [1; 16],
                offset: 0,
                resumed: false,
                number: Some(1),
                replay: Some(0),
            },
            TermEvent::Available {
                terminals: vec![AvailableTerm {
                    number: 1,
                    token: [1; 16],
                }],
            },
            TermEvent::Output {
                id: 1,
                data: vec![0x1b, b'[', b'm'],
            },
            TermEvent::Exited {
                id: 1,
                code: Some(-1),
            },
            TermEvent::Exited { id: 1, code: None },
            TermEvent::Failed {
                id: 1,
                error: TermError::Unknown(77),
                detail: Some("x".into()),
            },
        ];
        for e in events {
            let back: TermEvent = minicbor::decode(&minicbor::to_vec(&e).unwrap()).unwrap();
            assert_eq!(back, e);
        }
    }

    #[test]
    fn sizes_are_sanitized() {
        assert_eq!(
            TermSize { cols: 0, rows: 0 }.sanitized(),
            TermSize { cols: 1, rows: 1 }
        );
        assert_eq!(
            TermSize {
                cols: 9999,
                rows: 9999
            }
            .sanitized(),
            TermSize {
                cols: 1000,
                rows: 500
            }
        );
        assert_eq!(
            serde_json::to_value(TermSize { cols: 80, rows: 24 }).unwrap(),
            serde_json::json!({ "cols": 80, "rows": 24 })
        );
    }

    /// 一条输出加上消息的外层和加密开销放得进控制通道的一帧
    #[test]
    fn a_chunk_fits_the_control_lane() {
        let m = crate::session::HostMsg::Terminal(Some(TermEvent::Output {
            id: u32::MAX,
            data: vec![0xff; CHUNK],
        }));
        let n = crate::framing::encode(&m).len() - crate::framing::PREFIX
            + crate::handshake::SEAL_OVERHEAD;
        assert!(n <= crate::MAX_CONTROL_MSG, "{n}");
        let m = crate::session::ControllerMsg::Terminal(Some(TermRequest::Input {
            id: u32::MAX,
            data: vec![0xff; MAX_INPUT],
        }));
        let n = crate::framing::encode(&m).len() - crate::framing::PREFIX
            + crate::handshake::SEAL_OVERHEAD;
        assert!(n <= crate::MAX_CONTROL_MSG, "{n}");
    }
}
