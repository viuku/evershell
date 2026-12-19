//! 剪贴板里的位图：只给编码好的这一份 PNG，不把图片写进临时文件，也不根据对方给的路径读磁盘。
use std::io::{Cursor, Read};

use airhand_proto::files::{FileEntry, FileError, FileKind, MAX_CLIPBOARD_PNG};
use bytes::Bytes;

use super::Provider;

pub(super) struct Png(Bytes);

const NAME: &str = "clipboard.png";

impl Png {
    pub(super) fn new(bytes: Bytes) -> Option<Self> {
        (1..=MAX_CLIPBOARD_PNG)
            .contains(&bytes.len())
            .then_some(Self(bytes))
    }

    fn entry(&self) -> FileEntry {
        FileEntry {
            path: vec![NAME.into()],
            kind: FileKind::File,
            size: self.0.len() as u64,
            mtime: None,
            target: None,
        }
    }
}

impl Provider for Png {
    fn items(&self) -> Vec<FileEntry> {
        vec![self.entry()]
    }

    fn read_dir(&self, _: &[String]) -> Result<Vec<FileEntry>, FileError> {
        Err(FileError::NotFound)
    }

    fn open(
        &self,
        path: &[String],
        offset: u64,
    ) -> Result<(Box<dyn Read + Send>, FileEntry), FileError> {
        if path != [NAME] {
            return Err(FileError::NotFound);
        }
        if offset > self.0.len() as u64 {
            return Err(FileError::Invalid);
        }
        let mut data = Cursor::new(self.0.clone());
        data.set_position(offset);
        Ok((Box::new(data), self.entry()))
    }
}
