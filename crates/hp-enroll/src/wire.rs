//! 登记通道上的帧和消息。
//!
//! 一帧 = 类型（1 字节）+ 长度（4 字节，大端）+ 内容。每种消息有自己的长度上限，先看头再决定读不读内容，
//! 超了直接断开；认不出的类型同样断开。内容按固定顺序解析，必须正好用完，多一个字节也算不合规。
//! 对方发来的一切都是不可信输入：这里只管形状（长度、范围、字符），含义由 client / server 判断。

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// 第一条消息开头的魔数，认出「这是登记通道」，免得别的协议误连进来时被当成 NTLM 令牌去解析
pub const MAGIC: [u8; 8] = *b"EVSHENRL";
/// 登记协议的版本。两端必须相同，不协商（和 airhand 的做法一致）
pub const VERSION: u16 = 1;

/// NTLM 令牌的上限。Windows 的 NTLM 包报的 cbMaxToken 是 2888，sspi 是 2010；留一点余量
pub const MAX_TOKEN: usize = 4096;
/// 封装记录（密文加标签）的上限。实际两条记录都在 200 字节以内
pub const MAX_RECORD: usize = 1024;
/// 随机数长度
pub const NONCE_LEN: usize = 32;

/// 帧头长度：类型 1 + 长度 4
const HEADER: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    ClientHello = 1,
    ServerChallenge = 2,
    ClientAuth = 3,
    ServerFinish = 4,
    Error = 0x7f,
}

impl Kind {
    fn from_u8(b: u8) -> Option<Self> {
        Some(match b {
            1 => Self::ClientHello,
            2 => Self::ServerChallenge,
            3 => Self::ClientAuth,
            4 => Self::ServerFinish,
            0x7f => Self::Error,
            _ => return None,
        })
    }

    /// 内容的长度上限（含各字段的长度前缀）
    fn max_len(self) -> usize {
        match self {
            Self::ClientHello => MAGIC.len() + 2 + NONCE_LEN + 2 + MAX_TOKEN,
            Self::ServerChallenge => 2 + NONCE_LEN + 2 + MAX_TOKEN,
            Self::ClientAuth => 2 + MAX_TOKEN + 2 + MAX_RECORD,
            Self::ServerFinish => 2 + MAX_RECORD,
            Self::Error => 1 + 4,
        }
    }
}

/// 对方报来的错误种类。「用户不存在」「密码错」故意不细分，都是 `Denied`；密码已经核对通过、只是账户不在允许的组时
/// 回 `NotAllowed`（2026-12-19 所有者定：这时密码是对的，说出原因不多泄露什么，界面能说清该怎么办）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    /// 验证没通过（任何原因）
    Denied,
    /// 尝试太频繁，过 `retry_after` 秒再试
    RateLimited { retry_after: u32 },
    /// 协议版本不同；附带对方的版本
    VersionMismatch { version: u16 },
    /// 收到的数据不合规
    Protocol,
    /// 对方内部出错（例如存不下配对记录）
    Unavailable,
    /// 密码正确，但账户不在允许远程登录的组（管理员组、「远程桌面用户」组）
    NotAllowed,
    /// 已授权的设备满了（被控端默认最多 32 台），先撤销不用的再登记。只在验证通过、记录打开之后才会说
    Full,
}

impl ErrorCode {
    fn encode(self, out: &mut Vec<u8>) {
        let (code, arg) = match self {
            Self::Denied => (1u8, 0u32),
            Self::RateLimited { retry_after } => (2, retry_after),
            Self::VersionMismatch { version } => (3, u32::from(version)),
            Self::Protocol => (4, 0),
            Self::Unavailable => (5, 0),
            Self::NotAllowed => (6, 0),
            Self::Full => (7, 0),
        };
        out.push(code);
        out.extend_from_slice(&arg.to_be_bytes());
    }

    fn decode(r: &mut Reader<'_>) -> Result<Self, WireError> {
        let code = r.u8()?;
        let arg = r.u32()?;
        Ok(match code {
            1 => Self::Denied,
            2 => Self::RateLimited { retry_after: arg },
            3 => Self::VersionMismatch {
                version: u16::try_from(arg).map_err(|_| WireError::Malformed)?,
            },
            4 => Self::Protocol,
            5 => Self::Unavailable,
            6 => Self::NotAllowed,
            7 => Self::Full,
            _ => return Err(WireError::Malformed),
        })
    }
}

/// 登记通道上的消息
#[derive(Clone, PartialEq, Eq)]
pub enum Message {
    /// 主控端 → 被控端：魔数、版本、主控端随机数、NTLM 的 NEGOTIATE
    ClientHello {
        version: u16,
        client_nonce: [u8; NONCE_LEN],
        token: Vec<u8>,
    },
    /// 被控端 → 主控端：版本、被控端随机数、NTLM 的 CHALLENGE
    ServerChallenge {
        version: u16,
        server_nonce: [u8; NONCE_LEN],
        token: Vec<u8>,
    },
    /// 主控端 → 被控端：NTLM 的 AUTHENTICATE，和用会话密钥封装的主控端记录
    ClientAuth { token: Vec<u8>, record: Vec<u8> },
    /// 被控端 → 主控端：用会话密钥封装的被控端记录
    ServerFinish { record: Vec<u8> },
    /// 任一方 → 对方：出错，之后断开
    Error(ErrorCode),
}

// 令牌和记录不打印内容（NTLM 的 AUTHENTICATE 里有用户名和可用来离线猜密码的应答），只打印长度
impl std::fmt::Debug for Message {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ClientHello { version, token, .. } => {
                write!(
                    f,
                    "ClientHello {{ version: {version}, token: {} 字节 }}",
                    token.len()
                )
            }
            Self::ServerChallenge { version, token, .. } => {
                write!(
                    f,
                    "ServerChallenge {{ version: {version}, token: {} 字节 }}",
                    token.len()
                )
            }
            Self::ClientAuth { token, record } => {
                write!(
                    f,
                    "ClientAuth {{ token: {} 字节, record: {} 字节 }}",
                    token.len(),
                    record.len()
                )
            }
            Self::ServerFinish { record } => {
                write!(f, "ServerFinish {{ record: {} 字节 }}", record.len())
            }
            Self::Error(code) => write!(f, "Error({code:?})"),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum WireError {
    #[error("连接出错：{0}")]
    Io(#[from] std::io::Error),
    #[error("数据不合规")]
    Malformed,
    #[error("不是登记协议")]
    BadMagic,
}

impl Message {
    pub fn kind(&self) -> Kind {
        match self {
            Self::ClientHello { .. } => Kind::ClientHello,
            Self::ServerChallenge { .. } => Kind::ServerChallenge,
            Self::ClientAuth { .. } => Kind::ClientAuth,
            Self::ServerFinish { .. } => Kind::ServerFinish,
            Self::Error(_) => Kind::Error,
        }
    }

    /// 编成一整帧。字段超过上限时返回 `Malformed`（本机的程序错误，不发出去）
    pub fn encode(&self) -> Result<Vec<u8>, WireError> {
        let mut body = Vec::new();
        match self {
            Self::ClientHello {
                version,
                client_nonce,
                token,
            } => {
                body.extend_from_slice(&MAGIC);
                body.extend_from_slice(&version.to_be_bytes());
                body.extend_from_slice(client_nonce);
                put_bytes(&mut body, token, MAX_TOKEN)?;
            }
            Self::ServerChallenge {
                version,
                server_nonce,
                token,
            } => {
                body.extend_from_slice(&version.to_be_bytes());
                body.extend_from_slice(server_nonce);
                put_bytes(&mut body, token, MAX_TOKEN)?;
            }
            Self::ClientAuth { token, record } => {
                put_bytes(&mut body, token, MAX_TOKEN)?;
                put_bytes(&mut body, record, MAX_RECORD)?;
            }
            Self::ServerFinish { record } => put_bytes(&mut body, record, MAX_RECORD)?,
            Self::Error(code) => code.encode(&mut body),
        }
        let kind = self.kind();
        if body.len() > kind.max_len() {
            return Err(WireError::Malformed);
        }
        let mut frame = Vec::with_capacity(HEADER + body.len());
        frame.push(kind as u8);
        frame.extend_from_slice(
            &u32::try_from(body.len())
                .map_err(|_| WireError::Malformed)?
                .to_be_bytes(),
        );
        frame.extend_from_slice(&body);
        Ok(frame)
    }

    /// 解一帧的内容（不含帧头）
    pub fn decode(kind: Kind, body: &[u8]) -> Result<Self, WireError> {
        let mut r = Reader(body);
        let msg = match kind {
            Kind::ClientHello => {
                let magic: [u8; 8] = r.array()?;
                if magic != MAGIC {
                    return Err(WireError::BadMagic);
                }
                let version = r.u16()?;
                let client_nonce = r.array()?;
                let token = r.bytes(MAX_TOKEN)?;
                Self::ClientHello {
                    version,
                    client_nonce,
                    token,
                }
            }
            Kind::ServerChallenge => {
                let version = r.u16()?;
                let server_nonce = r.array()?;
                let token = r.bytes(MAX_TOKEN)?;
                Self::ServerChallenge {
                    version,
                    server_nonce,
                    token,
                }
            }
            Kind::ClientAuth => {
                let token = r.bytes(MAX_TOKEN)?;
                let record = r.bytes(MAX_RECORD)?;
                Self::ClientAuth { token, record }
            }
            Kind::ServerFinish => Self::ServerFinish {
                record: r.bytes(MAX_RECORD)?,
            },
            Kind::Error => Self::Error(ErrorCode::decode(&mut r)?),
        };
        r.finish()?;
        Ok(msg)
    }
}

/// 读一帧。先读 5 字节的头，类型认不出、长度超过这种消息的上限都直接报错，不读内容
pub async fn read_message<R: AsyncRead + Unpin>(r: &mut R) -> Result<Message, WireError> {
    let mut head = [0u8; HEADER];
    r.read_exact(&mut head).await?;
    let kind = Kind::from_u8(head[0]).ok_or(WireError::Malformed)?;
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > kind.max_len() {
        return Err(WireError::Malformed);
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;
    Message::decode(kind, &body)
}

pub async fn write_message<W: AsyncWrite + Unpin>(
    w: &mut W,
    msg: &Message,
) -> Result<(), WireError> {
    let frame = msg.encode()?;
    w.write_all(&frame).await?;
    w.flush().await?;
    Ok(())
}

fn put_bytes(out: &mut Vec<u8>, data: &[u8], max: usize) -> Result<(), WireError> {
    if data.len() > max {
        return Err(WireError::Malformed);
    }
    out.extend_from_slice(
        &u16::try_from(data.len())
            .map_err(|_| WireError::Malformed)?
            .to_be_bytes(),
    );
    out.extend_from_slice(data);
    Ok(())
}

/// 按顺序取字段的游标。任何越界都是 `Malformed`
pub(crate) struct Reader<'a>(pub(crate) &'a [u8]);

impl<'a> Reader<'a> {
    pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8], WireError> {
        if self.0.len() < n {
            return Err(WireError::Malformed);
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }

    pub(crate) fn u8(&mut self) -> Result<u8, WireError> {
        Ok(self.take(1)?[0])
    }

    pub(crate) fn u16(&mut self) -> Result<u16, WireError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    pub(crate) fn u32(&mut self) -> Result<u32, WireError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub(crate) fn array<const N: usize>(&mut self) -> Result<[u8; N], WireError> {
        let b = self.take(N)?;
        let mut out = [0u8; N];
        out.copy_from_slice(b);
        Ok(out)
    }

    /// 两字节长度前缀加内容，长度不能超过 `max`
    pub(crate) fn bytes(&mut self, max: usize) -> Result<Vec<u8>, WireError> {
        let len = usize::from(self.u16()?);
        if len > max {
            return Err(WireError::Malformed);
        }
        Ok(self.take(len)?.to_vec())
    }

    /// 必须正好用完
    pub(crate) fn finish(&self) -> Result<(), WireError> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(WireError::Malformed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn samples() -> Vec<Message> {
        vec![
            Message::ClientHello {
                version: VERSION,
                client_nonce: [7; NONCE_LEN],
                token: vec![1, 2, 3],
            },
            Message::ServerChallenge {
                version: VERSION,
                server_nonce: [9; NONCE_LEN],
                token: vec![4; 300],
            },
            Message::ClientAuth {
                token: vec![5; MAX_TOKEN],
                record: vec![6; MAX_RECORD],
            },
            Message::ServerFinish { record: vec![] },
            Message::Error(ErrorCode::Denied),
            Message::Error(ErrorCode::RateLimited { retry_after: 90 }),
            Message::Error(ErrorCode::VersionMismatch { version: 7 }),
            Message::Error(ErrorCode::Protocol),
            Message::Error(ErrorCode::Unavailable),
            Message::Error(ErrorCode::NotAllowed),
            Message::Error(ErrorCode::Full),
        ]
    }

    #[tokio::test]
    async fn every_message_round_trips() {
        for msg in samples() {
            let frame = msg.encode().unwrap();
            let got = read_message(&mut &frame[..]).await.unwrap();
            assert_eq!(got, msg);
        }
    }

    #[test]
    fn oversized_fields_are_not_encoded() {
        let msg = Message::ClientAuth {
            token: vec![0; MAX_TOKEN + 1],
            record: vec![],
        };
        assert!(matches!(msg.encode(), Err(WireError::Malformed)));
        let msg = Message::ServerFinish {
            record: vec![0; MAX_RECORD + 1],
        };
        assert!(matches!(msg.encode(), Err(WireError::Malformed)));
    }

    #[tokio::test]
    async fn oversized_frame_is_rejected_before_reading_the_body() {
        // 声称 4 GiB 的 ClientAuth：只有头，没有内容。要在读内容之前就报错，不分配内存
        let frame = [Kind::ClientAuth as u8, 0xff, 0xff, 0xff, 0xff];
        assert!(matches!(
            read_message(&mut &frame[..]).await,
            Err(WireError::Malformed)
        ));
        // 刚好超过上限一个字节
        let len = (Kind::Error.max_len() + 1) as u32;
        let mut frame = vec![Kind::Error as u8];
        frame.extend_from_slice(&len.to_be_bytes());
        frame.extend_from_slice(&[0; 6]);
        assert!(matches!(
            read_message(&mut &frame[..]).await,
            Err(WireError::Malformed)
        ));
    }

    #[tokio::test]
    async fn unknown_kind_and_garbage_are_rejected() {
        let frame = [0x42, 0, 0, 0, 0];
        assert!(matches!(
            read_message(&mut &frame[..]).await,
            Err(WireError::Malformed)
        ));
        // HTTP 请求误连进来
        let frame = b"GET / HTTP/1.1\r\n\r\n";
        assert!(read_message(&mut &frame[..]).await.is_err());
    }

    #[tokio::test]
    async fn truncated_frames_are_io_errors() {
        let frame = Message::ClientAuth {
            token: vec![1; 10],
            record: vec![2; 10],
        }
        .encode()
        .unwrap();
        for cut in 0..frame.len() {
            let r = read_message(&mut &frame[..cut]).await;
            assert!(matches!(r, Err(WireError::Io(_))), "截到 {cut} 字节");
        }
    }

    #[test]
    fn trailing_bytes_and_inner_overruns_are_rejected() {
        // 多一个字节
        let mut body = Message::ServerFinish { record: vec![1, 2] }
            .encode()
            .unwrap()[HEADER..]
            .to_vec();
        body.push(0);
        assert!(matches!(
            Message::decode(Kind::ServerFinish, &body),
            Err(WireError::Malformed)
        ));
        // 内部长度前缀超过实际内容
        let body = [0x00, 0x10, 1, 2];
        assert!(matches!(
            Message::decode(Kind::ServerFinish, &body),
            Err(WireError::Malformed)
        ));
        // 内部长度前缀超过这个字段的上限
        let mut body = ((MAX_RECORD + 1) as u16).to_be_bytes().to_vec();
        body.extend(std::iter::repeat_n(0, MAX_RECORD + 1));
        assert!(matches!(
            Message::decode(Kind::ServerFinish, &body),
            Err(WireError::Malformed)
        ));
    }

    #[test]
    fn bad_magic_is_its_own_error() {
        let mut frame = Message::ClientHello {
            version: VERSION,
            client_nonce: [0; NONCE_LEN],
            token: vec![],
        }
        .encode()
        .unwrap();
        frame[HEADER] ^= 1;
        assert!(matches!(
            Message::decode(Kind::ClientHello, &frame[HEADER..]),
            Err(WireError::BadMagic)
        ));
    }

    #[test]
    fn unknown_error_code_is_malformed() {
        assert!(matches!(
            Message::decode(Kind::Error, &[9, 0, 0, 0, 0]),
            Err(WireError::Malformed)
        ));
        // 版本号超出 u16
        assert!(matches!(
            Message::decode(Kind::Error, &[3, 0, 1, 0, 0]),
            Err(WireError::Malformed)
        ));
    }

    #[test]
    fn debug_does_not_print_tokens() {
        let msg = Message::ClientAuth {
            token: b"SECRET-ish".to_vec(),
            record: vec![],
        };
        let s = format!("{msg:?}");
        assert!(!s.contains("SECRET"), "{s}");
    }
}
