//! 终端的字符编码（连接“高级”页的字符编码，docs/specs/advanced-options.md）。
//!
//! 界面那头永远是 UTF-8：服务器的输出转成 UTF-8 再交出去，键盘输入从 UTF-8 转成服务器的编码再发。
//! UTF-8 的服务器原样收发，不经过这里的转换。

use std::borrow::Cow;

use encoding_rs::{BIG5, DecoderResult, EncoderResult, Encoding, GBK};

/// 服务器用的字符编码。只支持界面下拉框里那几种
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Charset {
    #[default]
    Utf8,
    /// 解码兼容 GB18030（WHATWG 编码标准的规定），编码只出 GBK 的双字节
    Gbk,
    Big5,
}

impl Charset {
    /// 界面存的名字（`UTF-8`、`GBK`、`Big5`），不区分大小写；不认识的返回 None
    pub fn from_label(label: &str) -> Option<Self> {
        match label.trim().to_ascii_lowercase().as_str() {
            "utf-8" | "utf8" => Some(Self::Utf8),
            "gbk" => Some(Self::Gbk),
            "big5" => Some(Self::Big5),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Gbk => "GBK",
            Self::Big5 => "Big5",
        }
    }

    fn encoding(self) -> Option<&'static Encoding> {
        match self {
            Self::Utf8 => None,
            Self::Gbk => Some(GBK),
            Self::Big5 => Some(BIG5),
        }
    }

    /// 解码服务器输出用的状态机，一个 shell 一个
    pub fn decoder(self) -> OutputDecoder {
        OutputDecoder(self.encoding().map(|e| e.new_decoder_without_bom_handling()))
    }

    /// 把界面写来的一段输入转成服务器的编码。
    ///
    /// 界面每次写的是一段完整的 UTF-8 文字（按整段编码后发出），合法的部分转换，
    /// 该编码里没有的字符发 `?`；不是合法 UTF-8 的字节原样发出：那是 xterm 的 onBinary
    /// （老式鼠标上报这类二进制数据），转了反而坏
    pub fn encode_input(self, data: &[u8]) -> Cow<'_, [u8]> {
        let Some(encoding) = self.encoding() else { return Cow::Borrowed(data) };
        if data.is_ascii() {
            return Cow::Borrowed(data);
        }
        let mut out = Vec::with_capacity(data.len());
        for chunk in data.utf8_chunks() {
            encode_str(encoding, chunk.valid(), &mut out);
            out.extend_from_slice(chunk.invalid());
        }
        Cow::Owned(out)
    }
}

fn encode_str(encoding: &'static Encoding, mut s: &str, out: &mut Vec<u8>) {
    if s.is_empty() {
        return;
    }
    let mut encoder = encoding.new_encoder();
    let mut buf = [0u8; 1024];
    loop {
        let (result, read, written) = encoder.encode_from_utf8_without_replacement(s, &mut buf, true);
        out.extend_from_slice(&buf[..written]);
        s = &s[read..];
        match result {
            EncoderResult::InputEmpty => return,
            EncoderResult::OutputFull => {}
            // 默认的替换是 HTML 的 &#…; 写法，发到终端里没意义
            EncoderResult::Unmappable(_) => out.push(b'?'),
        }
    }
}

/// 服务器输出 → UTF-8。按字节流处理：一个字被拆在两块数据里时，前半截先留着，下一块来了再拼
pub struct OutputDecoder(Option<encoding_rs::Decoder>);

impl OutputDecoder {
    /// 转好的 UTF-8；前半截字留着时可能比输入短，甚至为空
    pub fn decode<'a>(&mut self, data: &'a [u8]) -> Cow<'a, [u8]> {
        match &mut self.0 {
            None => Cow::Borrowed(data),
            Some(d) => Cow::Owned(run(d, data, false)),
        }
    }

    /// 输出结束时调：留着的半截字（不会再有后半截了）变成 �
    pub fn finish(&mut self) -> Vec<u8> {
        match &mut self.0 {
            None => Vec::new(),
            Some(d) => run(d, &[], true),
        }
    }
}

fn run(decoder: &mut encoding_rs::Decoder, mut src: &[u8], last: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() * 3 / 2 + 4);
    let mut buf = [0u8; 4096];
    loop {
        let (result, read, written) = decoder.decode_to_utf8_without_replacement(src, &mut buf, last);
        out.extend_from_slice(&buf[..written]);
        src = &src[read..];
        match result {
            DecoderResult::InputEmpty => return out,
            DecoderResult::OutputFull => {}
            DecoderResult::Malformed(_, _) => out.extend_from_slice("\u{FFFD}".as_bytes()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(charset: Charset, chunks: &[&[u8]]) -> String {
        let mut d = charset.decoder();
        let mut out = Vec::new();
        for c in chunks {
            out.extend_from_slice(&d.decode(c));
        }
        out.extend(d.finish());
        String::from_utf8(out).unwrap()
    }

    /// 「你好」的 GBK 是 C4 E3 BA C3，Big5 是 A7 41 A6 6E
    const NIHAO_GBK: &[u8] = b"\xc4\xe3\xba\xc3";
    const NIHAO_BIG5: &[u8] = b"\xa7\x41\xa6\x6e";

    #[test]
    fn labels() {
        assert_eq!(Charset::from_label("UTF-8"), Some(Charset::Utf8));
        assert_eq!(Charset::from_label("gbk"), Some(Charset::Gbk));
        assert_eq!(Charset::from_label(" Big5 "), Some(Charset::Big5));
        assert_eq!(Charset::from_label("GB18030"), None);
        assert_eq!(Charset::from_label("ISO-8859-1"), None);
        for c in [Charset::Utf8, Charset::Gbk, Charset::Big5] {
            assert_eq!(Charset::from_label(c.label()), Some(c));
        }
    }

    #[test]
    fn decodes_split_characters() {
        assert_eq!(decode_all(Charset::Gbk, &[NIHAO_GBK]), "你好");
        // 每个字都被拆在两块里
        assert_eq!(decode_all(Charset::Gbk, &[b"\xc4", b"\xe3\xba", b"\xc3"]), "你好");
        assert_eq!(decode_all(Charset::Big5, &[b"\xa7", b"\x41\xa6", b"\x6e"]), "你好");
        // 拆开的前半截先不交出去
        let mut d = Charset::Gbk.decoder();
        assert!(d.decode(b"ab\xc4").as_ref() == b"ab");
        assert_eq!(d.decode(b"\xe3").as_ref(), "你".as_bytes());
    }

    #[test]
    fn escape_sequences_pass_through() {
        let mut input = b"\x1b[31m".to_vec();
        input.extend_from_slice(NIHAO_GBK);
        input.extend_from_slice(b"\x1b[0m\r\n");
        assert_eq!(decode_all(Charset::Gbk, &[&input]), "\x1b[31m你好\x1b[0m\r\n");
    }

    #[test]
    fn malformed_bytes_become_replacement() {
        // 前导字节后面跟的是 ESC：前导字节作废，ESC 照常（WHATWG 规定 ASCII 字节放回去重新处理）
        assert_eq!(decode_all(Charset::Gbk, &[b"\xc4\x1b[0m"]), "\u{FFFD}\x1b[0m");
        // 结束时还留着半截
        assert_eq!(decode_all(Charset::Gbk, &[b"ok\xc4"]), "ok\u{FFFD}");
    }

    #[test]
    fn utf8_is_untouched() {
        let mut d = Charset::Utf8.decoder();
        // 拆开的 UTF-8 原样交出去，由终端自己拼
        assert_eq!(d.decode(b"\xe4\xbd").as_ref(), b"\xe4\xbd");
        assert!(d.finish().is_empty());
        assert!(matches!(Charset::Utf8.encode_input("你好".as_bytes()), Cow::Borrowed(_)));
    }

    #[test]
    fn encodes_input() {
        assert_eq!(Charset::Gbk.encode_input("你好".as_bytes()).as_ref(), NIHAO_GBK);
        assert_eq!(Charset::Big5.encode_input("你好".as_bytes()).as_ref(), NIHAO_BIG5);
        assert_eq!(Charset::Gbk.encode_input(b"ls -la\r").as_ref(), b"ls -la\r");
        // GBK 里没有的字发 ?，不发 HTML 的 &#…;
        assert_eq!(Charset::Gbk.encode_input("a😀b".as_bytes()).as_ref(), b"a?b");
        // 长输入跨过内部缓冲
        let long = "你".repeat(2000);
        assert_eq!(Charset::Gbk.encode_input(long.as_bytes()).as_ref(), b"\xc4\xe3".repeat(2000));
    }

    #[test]
    fn binary_input_passes_through() {
        // X10 鼠标上报：ESC [ M 后面三个字节，坐标大时是 0x80 以上的单字节，不是合法 UTF-8
        let mouse = b"\x1b[M \xa1\xb2";
        assert_eq!(Charset::Gbk.encode_input(mouse).as_ref(), mouse);
        // 合法的部分照样转
        let mut mixed = "你".as_bytes().to_vec();
        mixed.push(0xff);
        assert_eq!(Charset::Gbk.encode_input(&mixed).as_ref(), b"\xc4\xe3\xff");
    }

    #[test]
    fn long_output_crosses_internal_buffer() {
        let input = NIHAO_GBK.repeat(3000);
        assert_eq!(decode_all(Charset::Gbk, &[&input]), "你好".repeat(3000));
    }
}
