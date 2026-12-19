//! 剪贴板图片只在内存里处理。线上是静态、无损的 RGBA8 PNG，不信任对方声称的文件大小或图片尺寸。
use std::borrow::Cow;
use std::io::Cursor;
use std::sync::Weak;
use std::sync::atomic::AtomicU64;

use airhand_link::controller::Clip;
use airhand_link::files::{RemoteFile, RemoteOffer};
use airhand_proto::files::MAX_CLIPBOARD_PNG;
use arboard::ImageData;
use tokio::sync::watch;

use super::{POLL, hash, retry_write, sequence, with_clipboard};

const MAX_SIDE: usize = 16_384;
const MAX_RGBA: usize = 64 << 20;

fn rgba_len(width: usize, height: usize) -> Option<usize> {
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return None;
    }
    let n = width.checked_mul(height)?.checked_mul(4)?;
    (n <= MAX_RGBA).then_some(n)
}

// 比较尺寸和像素而不是 PNG 字节：系统剪贴板不保留编码方式。
fn pixel_hash(image: &ImageData<'_>) -> u64 {
    hash(("rgba", image.width, image.height, image.bytes.as_ref()))
}

pub(super) fn encode(image: &ImageData<'_>) -> Option<Clip> {
    let (w, h) = (image.width, image.height);
    if rgba_len(w, h)? != image.bytes.len() {
        return None;
    }
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, w as u32, h as u32);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(&image.bytes).ok()?;
    writer.finish().ok()?;
    (png.len() <= MAX_CLIPBOARD_PNG).then(|| Clip::Image {
        png: png.into(),
        pixel_hash: pixel_hash(image),
    })
}

pub(crate) fn decode(data: &[u8]) -> Option<ImageData<'static>> {
    if data.len() > MAX_CLIPBOARD_PNG {
        return None;
    }
    let mut decoder =
        png::Decoder::new_with_limits(Cursor::new(data), png::Limits { bytes: 16 << 20 });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let info = decoder.read_header_info().ok()?;
    let (width, height) = (info.width as usize, info.height as usize);
    let n = rgba_len(width, height)?;
    if (info.color_type, info.bit_depth) != (png::ColorType::Rgba, png::BitDepth::Eight) {
        return None;
    }
    let mut reader = decoder.read_info().ok()?;
    if reader.info().animation_control.is_some() || reader.output_buffer_size()? != n {
        return None;
    }
    let mut rgba = vec![0; n];
    reader.next_frame(&mut rgba).ok()?;
    reader.finish().ok()?;
    Some(ImageData {
        width,
        height,
        bytes: rgba.into(),
    })
}

/// 队列里、正在取、解码或写入的一张图片。无论成功、放不了还是中途被新内容取代，都解除对方的粘贴键等待。
pub(super) struct Incoming {
    pub offer: RemoteOffer,
    pub file: RemoteFile,
}

impl Drop for Incoming {
    fn drop(&mut self) {
        self.offer.ready();
    }
}

impl Incoming {
    /// 在唯一的阻塞写任务上取图、解码、写入。新写入可立即打断网络等待；本机在传输时又复制了东西也不覆盖它。
    pub fn write(
        &mut self,
        changed: &mut watch::Receiver<()>,
        synced: &Weak<AtomicU64>,
    ) -> Option<u64> {
        let Self { offer, file } = self;
        // 在前一项写完之后记下序号，否则会把我们自己的前一次写入当作更新的本机复制。
        let seq = sequence();
        let current = || synced.strong_count() != 0 && offer.is_current() && sequence() == seq;
        let data = offer
            .runtime()
            .block_on(while_current(read_png(file), changed, current))?;
        let image = decode(&data)?;
        drop(data);
        let fingerprint = pixel_hash(&image);
        retry_write(
            || !changed.has_changed().unwrap_or(true) && current(),
            || place(&image),
        )
        .then_some(fingerprint)
    }
}

fn place(image: &ImageData<'_>) -> bool {
    with_clipboard(|c| {
        c.set_image(ImageData {
            width: image.width,
            height: image.height,
            bytes: Cow::Borrowed(&image.bytes),
        })
    })
    .is_ok()
}

async fn while_current<T>(
    read: impl Future<Output = Option<T>>,
    changed: &mut watch::Receiver<()>,
    current: impl Fn() -> bool,
) -> Option<T> {
    tokio::select! {
        biased;
        _ = changed.changed() => None,
        _ = async { while current() { tokio::time::sleep(POLL).await; } } => None,
        data = read => data,
    }
}

/// `RemoteOffer::image` 已经按编码大小筛过。复用文件流的额度、加密和中转限额，不占用控制 / 大块通道。
async fn read_png(file: &mut RemoteFile) -> Option<Vec<u8>> {
    let len = usize::try_from(file.size()).ok()?;
    if !(1..=MAX_CLIPBOARD_PNG).contains(&len) {
        return None;
    }
    let mut data = vec![0; len];
    let mut pos = 0;
    while pos < len {
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(30),
            file.read(&mut data[pos..]),
        )
        .await
        .ok()?
        .ok()?;
        if n == 0 {
            return None;
        }
        pos += n;
    }
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_pixels_dimensions_alpha_and_echo_hash() {
        let pixels = ImageData {
            width: 2,
            height: 1,
            bytes: Cow::Borrowed(&[1, 2, 3, 255, 9, 8, 7, 64]),
        };
        let Some(Clip::Image {
            png,
            pixel_hash: sent,
        }) = encode(&pixels)
        else {
            panic!()
        };
        let received = decode(&png).unwrap();
        assert_eq!((received.width, received.height), (2, 1));
        assert_eq!(received.bytes, pixels.bytes);
        assert_eq!(pixel_hash(&received), sent);
        let vertical = ImageData {
            width: 1,
            height: 2,
            bytes: pixels.bytes.clone(),
        };
        assert_ne!(pixel_hash(&vertical), sent);
        assert!(decode(&png[..png.len() / 2]).is_none());
    }

    #[tokio::test]
    async fn new_local_or_remote_copy_cancels_a_stalled_image() {
        use std::cell::Cell;
        for local in [false, true] {
            let (tx, mut changed) = watch::channel(());
            let current = Cell::new(true);
            let (start, started) = tokio::sync::oneshot::channel();
            let read = async {
                start.send(()).unwrap();
                std::future::pending::<Option<Vec<u8>>>().await
            };
            let cancel = async {
                started.await.unwrap();
                if local {
                    current.set(false);
                } else {
                    tx.send_replace(());
                }
            };
            let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                tokio::join!(while_current(read, &mut changed, || current.get()), cancel)
            })
            .await
            .unwrap();
            assert!(result.is_none());
        }
    }

    #[test]
    #[ignore = "replaces the system clipboard; use an isolated desktop"]
    fn system_clipboard_roundtrips_a_bitmap() {
        let image = ImageData {
            width: 2,
            height: 1,
            bytes: Cow::Borrowed(&[25, 55, 70, 255, 0, 0, 0, 0]),
        };
        assert!(retry_write(|| true, || place(&image)));
        let Some(Clip::Image {
            png,
            pixel_hash: got,
        }) = super::super::read_clip().unwrap()
        else {
            panic!("expected a clipboard bitmap")
        };
        assert_eq!(got, pixel_hash(&image));
        assert_eq!(decode(&png).unwrap().bytes, image.bytes);
    }

    #[test]
    fn rejects_bad_dimensions_and_non_png() {
        assert!(rgba_len(0, 4).is_none());
        assert!(rgba_len(usize::MAX, 2).is_none());
        assert!(rgba_len(MAX_SIDE, MAX_SIDE).is_none());
        assert!(decode(b"not a PNG").is_none());
        assert!(
            encode(&ImageData {
                width: 2,
                height: 1,
                bytes: Cow::Borrowed(&[0; 4])
            })
            .is_none()
        );
    }
}
