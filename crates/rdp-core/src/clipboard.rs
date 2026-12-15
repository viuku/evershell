//! 剪贴板通道（只传文字）。
//!
//! IronRDP 的剪贴板状态机在通道收到数据时回调这里；回调里拿不到通道本身，所以只记下要做的事
//! （[`Action`]），由会话循环取走后再调通道、发数据。
//!
//! - 连上时不把本机剪贴板推过去，宿主发来 `Command::Clipboard` 才推（规格「剪贴板」）；
//! - 远程复制了文字就取过来（超过 [`CLIPBOARD_MAX`] 丢弃），清掉控制字符后交给宿主；
//! - 刚从远程取来的文字，宿主再原样发回来时不再推回去，免得两边来回打架。

use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest, FileContentsResponse,
    FormatDataRequest, FormatDataResponse, LockDataId, OwnedFormatDataResponse,
};
use ironrdp_pdu::impl_as_any;

/// 剪贴板文字上限（UTF-16 字节数）
pub(crate) const CLIPBOARD_MAX: usize = 8 * 1024 * 1024;

/// 会话循环要替剪贴板做的事
#[derive(Debug)]
pub(crate) enum Action {
    /// 告诉服务器本机剪贴板现在有什么（[`TextClipboard::formats`]）
    Advertise,
    /// 向服务器要远程剪贴板的文字
    Paste,
    /// 回答服务器要本机文字的请求
    Reply(OwnedFormatDataResponse),
    /// 远程复制的文字取到了，交给宿主
    Remote(String),
}

/// 只管文字的剪贴板后端
#[derive(Debug, Default)]
pub(crate) struct TextClipboard {
    /// 宿主要推给远程的文字（本机换行写法）
    local: Option<String>,
    /// 最近一次从远程取来的文字，用来认出宿主原样发回来的
    last_remote: Option<String>,
    /// 通道初始化完成
    ready: bool,
    actions: Vec<Action>,
}

impl_as_any!(TextClipboard);

impl TextClipboard {
    /// 宿主那边复制了文字。和刚从远程取来的一样、或者太长时不推
    pub fn set_local(&mut self, text: String) {
        if self.last_remote.as_deref() == Some(text.as_str()) {
            return;
        }
        if text.encode_utf16().count() * 2 > CLIPBOARD_MAX {
            return;
        }
        self.local = Some(text);
        // 通道还没初始化好时先记着，初始化时（on_request_format_list）一起报
        if self.ready {
            self.actions.push(Action::Advertise);
        }
    }

    /// 本机剪贴板现在能给的格式：没有文字时是空表（连上时就这样告诉服务器）
    pub fn formats(&self) -> Vec<ClipboardFormat> {
        match self.local {
            Some(_) => vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)],
            None => Vec::new(),
        }
    }

    pub fn take_actions(&mut self) -> Vec<Action> {
        std::mem::take(&mut self.actions)
    }
}

impl CliprdrBackend for TextClipboard {
    /// 传文件时服务器才用得到，这里不传文件；和 IronRDP 网页端一样给个占位名
    fn temporary_directory(&self) -> &str {
        ".cliprdr"
    }

    /// 只报长格式名（各家客户端都报，服务器默认按它发格式表）；不报传文件、锁剪贴板
    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
    }

    fn on_ready(&mut self) {
        self.ready = true;
    }

    /// 通道初始化时服务器要客户端报一次格式表：没有宿主发来的文字就报空表，不推本机内容
    fn on_request_format_list(&mut self) {
        self.actions.push(Action::Advertise);
    }

    fn on_process_negotiated_capabilities(&mut self, _capabilities: ClipboardGeneralCapabilityFlags) {}

    /// 远程复制了东西。Windows 有文字时总会带上 Unicode 文字格式（别的文字格式它自己转），只要这一种
    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        // 远程那边接管了剪贴板，本机的文字不再报给它
        self.local = None;
        if available_formats.iter().any(|f| f.id() == ClipboardFormatId::CF_UNICODETEXT) {
            self.actions.push(Action::Paste);
        }
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        let reply = match &self.local {
            Some(text) if request.format == ClipboardFormatId::CF_UNICODETEXT => {
                OwnedFormatDataResponse::new_unicode_string(&to_crlf(text))
            }
            _ => OwnedFormatDataResponse::new_error(),
        };
        self.actions.push(Action::Reply(reply));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if response.is_error() || response.data().len() > CLIPBOARD_MAX {
            return;
        }
        let text = clean(response.data());
        self.last_remote = Some(text.clone());
        self.actions.push(Action::Remote(text));
    }

    // 不传文件、不锁剪贴板（能力里没报这两项），服务器按协议不会发这些
    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}

    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}

    fn on_lock(&mut self, _data_id: LockDataId) {}

    fn on_unlock(&mut self, _data_id: LockDataId) {}

    /// 默认实现用 std 的时钟，在浏览器里会 panic；只有锁剪贴板才用得到时间，这里不锁
    fn now_ms(&self) -> u64 {
        0
    }
}

/// 本机的换行（`\n`）换成 Windows 的 `\r\n`
fn to_crlf(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\n', "\r\n")
}

/// 远程剪贴板的 UTF-16 文字：到第一个 NUL 为止，换行统一成 `\n`，去掉其余控制字符。
/// 文字可能被贴进 SSH 终端，ESC 这类控制字符能拼出终端控制序列（比如提前结束“括号粘贴”），一律去掉
fn clean(data: &[u8]) -> String {
    let units = data.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes(*b)).take_while(|u| *u != 0);
    let text: String = char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect();
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(text: &str) -> Vec<u8> {
        text.encode_utf16().flat_map(u16::to_le_bytes).collect()
    }

    fn remote(clip: &mut TextClipboard, data: Vec<u8>) -> Vec<Action> {
        clip.on_remote_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]);
        assert!(matches!(clip.take_actions()[..], [Action::Paste]));
        clip.on_format_data_response(FormatDataResponse::new_data(data));
        clip.take_actions()
    }

    #[test]
    fn nothing_local_is_pushed_on_connect() {
        let mut clip = TextClipboard::default();
        clip.on_request_format_list();
        assert!(matches!(clip.take_actions()[..], [Action::Advertise]));
        assert!(clip.formats().is_empty());
        clip.on_ready();
        assert!(clip.take_actions().is_empty());
    }

    #[test]
    fn local_text_is_advertised_and_served_with_crlf() {
        let mut clip = TextClipboard::default();
        clip.on_request_format_list();
        clip.on_ready();
        clip.take_actions();
        clip.set_local("第一行\n第二行".into());
        assert!(matches!(clip.take_actions()[..], [Action::Advertise]));
        assert_eq!(clip.formats(), vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]);

        clip.on_format_data_request(FormatDataRequest { format: ClipboardFormatId::CF_UNICODETEXT });
        let [Action::Reply(reply)] = &clip.take_actions()[..] else { panic!() };
        assert!(!reply.is_error());
        assert_eq!(reply.data(), [utf16("第一行\r\n第二行"), vec![0, 0]].concat());

        // 只报了 Unicode 文字，要别的格式回错误
        clip.on_format_data_request(FormatDataRequest { format: ClipboardFormatId::CF_TEXT });
        let [Action::Reply(reply)] = &clip.take_actions()[..] else { panic!() };
        assert!(reply.is_error());
    }

    #[test]
    fn local_text_before_ready_waits_for_channel() {
        let mut clip = TextClipboard::default();
        clip.set_local("早到的文字".into());
        assert!(clip.take_actions().is_empty());
        clip.on_request_format_list();
        assert!(matches!(clip.take_actions()[..], [Action::Advertise]));
        assert_eq!(clip.formats().len(), 1);
    }

    #[test]
    fn remote_text_is_cleaned() {
        let mut clip = TextClipboard::default();
        let mut data = utf16("a\x1b[201~b\r\nc\td\u{9b}e\r");
        data.extend_from_slice(&[0, 0]);
        data.extend_from_slice(&utf16("NUL 后面的不要"));
        let [Action::Remote(text)] = &remote(&mut clip, data)[..] else { panic!() };
        assert_eq!(text, "a[201~b\nc\tde\n");
    }

    #[test]
    fn remote_text_over_limit_is_dropped() {
        let mut clip = TextClipboard::default();
        assert!(remote(&mut clip, vec![b'a'; CLIPBOARD_MAX + 2]).is_empty());
        assert_eq!(remote(&mut clip, utf16(&"a".repeat(CLIPBOARD_MAX / 2))).len(), 1);
    }

    #[test]
    fn text_from_remote_is_not_pushed_back() {
        let mut clip = TextClipboard::default();
        clip.on_request_format_list();
        clip.on_ready();
        clip.take_actions();
        remote(&mut clip, utf16("来自远程\r\n"));
        clip.set_local("来自远程\n".into());
        assert!(clip.take_actions().is_empty());
        clip.set_local("本机新复制的".into());
        assert!(matches!(clip.take_actions()[..], [Action::Advertise]));
    }

    #[test]
    fn remote_without_text_is_ignored_and_error_response_too() {
        let mut clip = TextClipboard::default();
        clip.on_remote_copy(&[ClipboardFormat::new(ClipboardFormatId::CF_DIB)]);
        assert!(clip.take_actions().is_empty());
        clip.on_format_data_response(FormatDataResponse::new_error());
        assert!(clip.take_actions().is_empty());
    }
}
