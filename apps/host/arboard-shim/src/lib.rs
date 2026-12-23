//! arboard 的一层薄壳：其余原样转出去，只有「写进剪贴板」（[`Clipboard::set_text`]、[`Clipboard::set_image`]）
//! 每次各记一条 info 级日志，写「文字 / 图片」和成功、失败（失败带错误的种类），**不写内容、不写长度**。
//!
//! 为什么要这一层：被控端把主控端发来的文字、图片写进本机剪贴板的代码在 vendor 里（airhand v0.5.1 的
//! `clipboard.rs`），上游只在 debug 级记一句不分种类的「写入跳过或失败」，成功不记；正式安装的服务按 info 记日志，
//! 排查剪贴板问题时看不到这一步（2026-12-20）。不改 vendor，就在它调用的库这一层记。
//!
//! 被控端里调用写入的只有 vendor `clipboard.rs` 的写入任务（远程发来的内容），所以这里记下的就是「远程发来的内容
//! 写进本机剪贴板」。上游一次写入失败会隔 40 毫秒再试，最多 3 次，所以一次失败的写入可能记 2～3 条「失败」。
//! 读剪贴板（`get_text`、`get_image`、`get().file_list()`）不记。

#[cfg(windows)]
mod imp {
    use std::borrow::Cow;

    pub use arboard::{Error, Get, ImageData, Set, SetExtWindows};

    /// 同 `arboard::Clipboard`，写入时记日志（见模块说明）
    pub struct Clipboard(arboard::Clipboard);

    /// 失败的种类：只用错误的种类，不用 `Unknown` 里的说明文字（来自系统，不含剪贴板内容，但没必要进日志）
    pub fn reason(e: &Error) -> &'static str {
        match e {
            Error::ContentNotAvailable => "内容不可用",
            Error::ClipboardNotSupported => "不支持",
            Error::ClipboardOccupied => "剪贴板被其他程序占用",
            Error::ConversionFailure => "格式转换失败",
            _ => "其他错误",
        }
    }

    fn record(what: &str, r: &Result<(), Error>) {
        match r {
            Ok(()) => log::info!("剪贴板写入成功：{what}"),
            Err(e) => log::info!("剪贴板写入失败：{what}（{}）", reason(e)),
        }
    }

    impl Clipboard {
        pub fn new() -> Result<Self, Error> {
            arboard::Clipboard::new().map(Self)
        }

        pub fn get_text(&mut self) -> Result<String, Error> {
            self.0.get_text()
        }

        pub fn set_text<'a, T: Into<Cow<'a, str>>>(&mut self, text: T) -> Result<(), Error> {
            let r = self.0.set_text(text);
            record("文字", &r);
            r
        }

        pub fn get_image(&mut self) -> Result<ImageData<'static>, Error> {
            self.0.get_image()
        }

        pub fn set_image(&mut self, image: ImageData) -> Result<(), Error> {
            let r = self.0.set_image(image);
            record("图片", &r);
            r
        }

        pub fn get(&mut self) -> Get<'_> {
            self.0.get()
        }

        /// 只有测试用（放文件列表）；不经这里记日志
        pub fn set(&mut self) -> Set<'_> {
            self.0.set()
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// 失败的种类只是固定的几句话，`Unknown` 里的说明文字不会带出来
        #[test]
        fn reasons_never_carry_the_description() {
            let e = Error::Unknown {
                description: "secret clipboard text".into(),
            };
            assert_eq!(reason(&e), "其他错误");
            assert_eq!(reason(&Error::ClipboardOccupied), "剪贴板被其他程序占用");
        }
    }
}

#[cfg(windows)]
pub use imp::*;
