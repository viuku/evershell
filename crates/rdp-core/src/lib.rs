//! 远程桌面（RDP）内核。
//!
//! 包 IronRDP 不碰网络的那部分：只吃字节、吐字节，TCP 和 TLS 由宿主给（桌面端开 TCP + rustls，
//! 网页端以后经中转 + 浏览器里的 TLS），所以同一份代码在原生和 WASM 下都能编译。
//! 规格见 docs/specs/remote-desktop.md。
//!
//! - [`cert`]、[`known`]：服务器证书的指纹和首次信任记录，在发出密码之前校验；
//! - [`keymap`]、[`input`]：浏览器的按键、鼠标事件换成 RDP 的快速路径输入事件；
//! - [`tls`]：宿主跑 TLS 用的 rustls 配置（只认指纹，但握手签名照常校验）；
//! - [`session`]：连接和连上之后的收发循环，[`exit`]：会话为什么结束、该不该重连；
//! - [`drive`]：给自动安装用的内存虚拟盘（设备重定向通道），默认不公布；[`probe`]：自动安装确认「运行」窗口打开用的画面摘要。

mod audio;
pub mod cert;
mod clipboard;
pub mod drive;
pub mod exit;
mod frames;
pub mod input;
pub mod keymap;
pub mod known;
pub mod probe;
pub mod session;
pub mod tls;

pub use cert::CertInfo;
pub use drive::{DriveError, DriveEvent, DriveFiles};
pub use exit::{Exit, ExitKind};
pub use input::{Input, InputEvent, TypeTextError};
// 宿主要实现这几个 trait 把自己的字节流接进来（tokio 下直接用 ironrdp-tokio 的 TokioStream）
pub use ironrdp_async::{Framed, FramedRead, FramedWrite, StreamWrapper};
pub use known::CertCheck;
pub use session::{
    Command, ConnectError, Connected, Event, H264Factory, Options, Pointer, Stats, TlsUpgrade, Upgraded, connect, run,
};

/// 服务器给的文字（证书上的名字、断开原因、剪贴板之外要显示的东西）是不可信输入（docs/handbook/security.md 红线）：
/// 控制字符和改变文字方向、零宽的字符换成转义写法，超过 `max` 个字符的截断。
/// 和 ssh-core 的 `untrusted` 同一规则；这里不为一个函数依赖 ssh-core，免得远程桌面内核带上 russh
pub fn untrusted(s: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i == max {
            out.push('…');
            break;
        }
        if c.is_control() || is_bidi_or_invisible(c) {
            out.extend(c.escape_default());
        } else {
            out.push(c);
        }
    }
    out
}

/// 改变文字方向的（U+202A–202E、U+2066–2069、U+200E/F、U+061C）和零宽的格式字符
fn is_bidi_or_invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn untrusted_escapes_controls_and_bidi() {
        assert_eq!(untrusted("bye\r\nINFO fake line", 100), "bye\\r\\nINFO fake line");
        assert_eq!(untrusted("\x1b[31mred", 100), "\\u{1b}[31mred");
        assert_eq!(untrusted("abc\u{202E}gpj.exe", 100), "abc\\u{202e}gpj.exe");
        assert_eq!(untrusted("中文正常显示", 100), "中文正常显示");
        assert_eq!(untrusted("abcdef", 3), "abc…");
    }
}
