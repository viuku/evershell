//! 让用户在本机选一个文件，由应用自己读出来。
//!
//! 网页里的 `<input type="file">` 是 WKWebView 的网页进程去读，OneDrive、iCloud 里“仅在线”的文件
//! （本机只有占位，读的时候才下载）它读不出来，选了没反应（docs/handbook/pitfalls.md）。
//! 应用自己的进程去读，系统会先把文件下载下来。选私钥文件、导入完整备份（backup.rs）都走这里。

use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use zeroize::{Zeroize, Zeroizing};

/// 私钥文件最大多少：最长的 RSA 私钥也只有十几 KB，比这大的多半是选错了文件
const MAX_KEY_BYTES: u64 = 1024 * 1024;

#[derive(Serialize)]
pub struct PickedFile {
    name: String,
    text: String,
}

/// 内容可能是私钥：交给前端（序列化）以后清零这一份
impl Drop for PickedFile {
    fn drop(&mut self) {
        self.text.zeroize();
    }
}

/// 弹系统的选文件框选一个文件，取消返回 None。要在主线程调，选的时候会一直等着
#[cfg(target_os = "macos")]
pub fn pick_one() -> Result<Option<PathBuf>, String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};

    let mtm = MainThreadMarker::new().ok_or("文件选择窗口只能在主线程打开")?;
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(false);
    if panel.runModal() != NSModalResponseOK {
        return Ok(None);
    }
    Ok(panel.URL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())))
}

#[cfg(not(target_os = "macos"))]
pub fn pick_one() -> Result<Option<PathBuf>, String> {
    Err("当前系统暂不支持选择私钥文件，请直接粘贴私钥内容".into())
}

/// 读选中的私钥文件。文件在云盘里、本机只有占位时，这里会等系统把它下载下来
pub fn read_key_file(path: &Path) -> Result<PickedFile, String> {
    read_text_file(path, MAX_KEY_BYTES).map_err(|e| match e {
        ReadError::Io(message) => message,
        ReadError::TooLarge { name } => format!("「{name}」超过 1 MB，可能不是私钥文件"),
        ReadError::NotText { name } => format!("「{name}」不是文本文件，可能不是私钥文件"),
    })
}

/// [`read_text_file`] 失败的原因。超限、不是文本时各个调用方的说法不同，由调用方拼文案
pub enum ReadError {
    /// 读不了，已经是完整的提示：「无法读取「文件名」：原因」，云盘里的另加联网的提示
    Io(String),
    TooLarge { name: String },
    NotText { name: String },
}

/// 读用户选的文本文件（UTF-8），最多 `max_bytes` 字节：多读 1 字节，读到了就是超限。
/// 内容可能是私钥：出错返回时也清零，交出去的 [`PickedFile`] 丢弃时清零。
/// 文件在云盘里、本机只有占位时，这里会等系统把它下载下来
pub fn read_text_file(path: &Path, max_bytes: u64) -> Result<PickedFile, ReadError> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let mut bytes = Zeroizing::new(Vec::new());
    if let Err(e) = std::fs::File::open(path).and_then(|f| f.take(max_bytes + 1).read_to_end(&mut bytes)) {
        let hint = if in_cloud_folder(path) { "。如文件存放在云盘中，请联网后重试" } else { "" };
        return Err(ReadError::Io(format!("无法读取「{name}」：{}{hint}", ssh_core::describe_local_io(&e))));
    }
    if bytes.len() as u64 > max_bytes {
        return Err(ReadError::TooLarge { name });
    }
    let text = match String::from_utf8(std::mem::take(&mut *bytes)) {
        Ok(text) => text,
        Err(e) => {
            e.into_bytes().zeroize();
            return Err(ReadError::NotText { name });
        }
    };
    Ok(PickedFile { name, text })
}

/// Mac 上云盘的文件夹：OneDrive、Google Drive、Dropbox 等在 ~/Library/CloudStorage，iCloud 云盘在 ~/Library/Mobile Documents
fn in_cloud_folder(path: &Path) -> bool {
    let path = path.to_string_lossy();
    path.contains("/Library/CloudStorage/") || path.contains("/Library/Mobile Documents/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str, data: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("evershell-local-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, data).unwrap();
        path
    }

    #[test]
    fn reads_text_key() {
        let path = temp_file("id_ed25519", b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
        let Ok(picked) = read_key_file(&path) else { panic!("应该读得出来") };
        assert_eq!(picked.name, "id_ed25519");
        assert!(picked.text.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
    }

    #[test]
    fn rejects_binary_and_huge_files() {
        let binary = temp_file("photo.jpg", &[0xff, 0xd8, 0xff, 0xe0, 0x00]);
        assert!(read_key_file(&binary).err().unwrap().contains("不是文本文件"));
        let huge = temp_file("big.txt", &vec![b'a'; (MAX_KEY_BYTES + 1) as usize]);
        assert!(read_key_file(&huge).err().unwrap().contains("超过 1 MB"));
    }

    #[test]
    fn read_text_file_limits_and_checks_utf8() {
        // 正好 max 字节可以，多 1 字节就超限
        let exact = temp_file("exact.txt", "文本ab".as_bytes());
        let Ok(picked) = read_text_file(&exact, 8) else { panic!("8 字节应该读得出来") };
        assert_eq!((picked.name.as_str(), picked.text.as_str()), ("exact.txt", "文本ab"));
        assert!(matches!(read_text_file(&exact, 7), Err(ReadError::TooLarge { name }) if name == "exact.txt"));

        let binary = temp_file("blob.bin", &[b'{', 0xff, 0xfe, b'}']);
        assert!(matches!(read_text_file(&binary, 1024), Err(ReadError::NotText { name }) if name == "blob.bin"));

        let Err(ReadError::Io(message)) = read_text_file(Path::new("/nonexistent/evershell/a.evershell-backup"), 1024) else {
            panic!("不存在的文件应该报读不了");
        };
        assert!(message.starts_with("无法读取「a.evershell-backup」："), "{message}");
    }

    #[test]
    fn missing_file_names_the_file() {
        let err = read_key_file(Path::new("/nonexistent/evershell/id_rsa")).err().unwrap();
        assert!(err.starts_with("无法读取「id_rsa」"));
        let err = read_key_file(Path::new("/Users/x/Library/CloudStorage/OneDrive/id_rsa")).err().unwrap();
        assert!(err.ends_with("请联网后重试"));
    }
}
