//! 「把远程桌面的会话接到那台电脑的屏幕上」（[`crate::Request::HandOver`]）两端共用的东西：一次性口令、口令文件的名字、
//! 主控端最多等多久。规格见 docs/specs/stream-handover.md。
//!
//! 口令证明「发请求的主控端就是那条远程桌面连接的客户端」：主控端把它放进远程桌面连接自带的虚拟盘
//! （`\\tsclient\EverShell\`[`HANDOVER_FILE`]，只有这条连接的客户端能往里放东西），同时经控制通道发给被控端；被控端在
//! 目标会话里把文件读出来比对。

use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use zeroize::Zeroize;

/// 虚拟盘的名字。和 `rdp_core::drive::DRIVE_NAME` 一样（桌面端有测试核对）
pub const HANDOVER_DRIVE: &str = "EverShell";
/// 虚拟盘上口令文件的名字。内容正好是口令的 [`HANDOVER_TEXT_LEN`] 个字符，没有换行、没有 BOM
pub const HANDOVER_FILE: &str = "handover.txt";
/// 口令多少字节
pub const HANDOVER_TOKEN_LEN: usize = 32;
/// 口令的线上写法和文件内容多少个字符（小写十六进制）
pub const HANDOVER_TEXT_LEN: usize = HANDOVER_TOKEN_LEN * 2;
/// 被控端处理一次最多多久，到了就回 `unavailable`
pub const HANDOVER_HOST_LIMIT: Duration = Duration::from_secs(45);
/// 主控端最多等多久（比被控端的上限长一点，等得到它的回答）
pub const HANDOVER_CALL_WAIT: Duration = Duration::from_secs(50);

/// 一次性口令：每次交接新取一个。Debug 不打印内容，比较是常数时间的，丢掉时清零
#[derive(Clone)]
pub struct HandoverToken([u8; HANDOVER_TOKEN_LEN]);

impl HandoverToken {
    pub fn generate() -> Self {
        let mut t = [0u8; HANDOVER_TOKEN_LEN];
        getrandom::fill(&mut t).expect("系统随机数");
        Self(t)
    }

    /// 只认正好 64 个小写十六进制字符，别的一律不认（大写、空白、换行、BOM 都不行）
    pub fn parse(text: &[u8]) -> Option<Self> {
        if text.len() != HANDOVER_TEXT_LEN {
            return None;
        }
        let digit = |b: u8| match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            _ => None,
        };
        let mut t = Self([0; HANDOVER_TOKEN_LEN]);
        for (out, pair) in t.0.iter_mut().zip(text.as_chunks::<2>().0) {
            *out = digit(pair[0])? << 4 | digit(pair[1])?;
        }
        Some(t)
    }

    /// 线上写法，也是口令文件的内容
    pub fn text(&self) -> String {
        use std::fmt::Write;
        self.0.iter().fold(String::with_capacity(HANDOVER_TEXT_LEN), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
    }
}

/// 常数时间：不管从哪一位开始不同，用时一样
impl PartialEq for HandoverToken {
    fn eq(&self, other: &Self) -> bool {
        crate::same(&self.0, &other.0)
    }
}
impl Eq for HandoverToken {}

impl std::fmt::Debug for HandoverToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HandoverToken(…)")
    }
}

impl Drop for HandoverToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl Serialize for HandoverToken {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.text())
    }
}

impl<'de> Deserialize<'de> for HandoverToken {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = String::deserialize(d)?;
        // 报错里不带内容
        Self::parse(text.as_bytes()).ok_or_else(|| serde::de::Error::custom("交接口令的格式不正确"))
    }
}
