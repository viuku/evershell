//! 剪贴板里的图片：PNG 和 RGBA 之间的转换，两个方向共用一套上限（docs/specs/stream-clipboard.md「图片」）。
//!
//! 被控端只认静态、8 位 RGBA 的 PNG，上限照它的（vendor/airhand/airhand-host/src/clipboard/image.rs 的 `encode`、
//! `decode`）：PNG 不超过 [`MAX_PNG_BYTES`]，单边不超过 [`MAX_SIDE`]，像素数据不超过 [`MAX_RGBA_BYTES`]。
//!
//! - **远程来的**（[`sanitize_remote`]）：不可信。只用 Rust 的 `png` 库解，只认 RGBA8、非动图，先看头里的尺寸再分配内存；
//!   解出来以后由我们重新编码，写进本机剪贴板的是我们自己编的 PNG，不把对方的字节交给系统的图片解析器。
//! - **本机的**（[`decode_local`]）：本机剪贴板是可信的一方，各种颜色类型、位深都收，统一转成 RGBA8，再按上限检查。

use std::io::Cursor;

/// PNG 最多多少字节（两个方向都是），airhand 协议的上限
pub const MAX_PNG_BYTES: usize = airhand_proto::files::MAX_CLIPBOARD_PNG;
/// 单边最多多少像素
pub const MAX_SIDE: u32 = 16_384;
/// RGBA 像素数据最多多少字节
pub const MAX_RGBA_BYTES: usize = 64 << 20;
/// 解码时 `png` 库自己的内存上限（不含输出的像素，同被控端）
const DECODE_LIMIT: usize = 16 << 20;

/// 转换失败的原因
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ImageError {
    /// 超过上限（尺寸、像素数据或编码后的大小）
    #[error("图片过大")]
    TooLarge,
    /// 不是合规的图片，或者不是被控端认的格式
    #[error("图片格式不正确")]
    Invalid,
}

/// 解码后的图片：8 位 RGBA，非预乘，逐行紧排
#[derive(Clone, PartialEq, Eq)]
pub struct Rgba {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

impl std::fmt::Debug for Rgba {
    // 像素不进日志
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Rgba")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// 这么大的图片要多少字节的 RGBA；超过上限（或是 0）时为 `None`
pub fn rgba_len(width: u32, height: u32) -> Option<usize> {
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return None;
    }
    let n = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)?;
    (n <= MAX_RGBA_BYTES).then_some(n)
}

/// 编成 8 位 RGBA、非隔行的 PNG（被控端认的那一种）。超过 [`MAX_PNG_BYTES`] 时为 [`ImageError::TooLarge`]
pub fn encode(image: &Rgba) -> Result<Vec<u8>, ImageError> {
    let n = rgba_len(image.width, image.height).ok_or(ImageError::TooLarge)?;
    if image.pixels.len() != n {
        return Err(ImageError::Invalid);
    }
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, image.width, image.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    // 同被控端：大图在慢的机器上也要快，压缩率差一点无所谓
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(|_| ImageError::Invalid)?;
    writer
        .write_image_data(&image.pixels)
        .map_err(|_| ImageError::Invalid)?;
    writer.finish().map_err(|_| ImageError::Invalid)?;
    if png.len() > MAX_PNG_BYTES {
        return Err(ImageError::TooLarge);
    }
    Ok(png)
}

fn decoder(data: &[u8]) -> png::Decoder<Cursor<&[u8]>> {
    let mut d = png::Decoder::new_with_limits(
        Cursor::new(data),
        png::Limits {
            bytes: DECODE_LIMIT,
        },
    );
    d.set_ignore_text_chunk(true);
    d.set_ignore_iccp_chunk(true);
    d
}

/// 远程来的 PNG（不可信）：只认 8 位 RGBA、非动图，尺寸和大小按上限
pub fn decode_remote(data: &[u8]) -> Result<Rgba, ImageError> {
    if data.len() > MAX_PNG_BYTES {
        return Err(ImageError::TooLarge);
    }
    let mut d = decoder(data);
    let info = d.read_header_info().map_err(|_| ImageError::Invalid)?;
    let (width, height) = (info.width, info.height);
    let n = rgba_len(width, height).ok_or(ImageError::TooLarge)?;
    if (info.color_type, info.bit_depth) != (png::ColorType::Rgba, png::BitDepth::Eight) {
        return Err(ImageError::Invalid);
    }
    let mut reader = d.read_info().map_err(|_| ImageError::Invalid)?;
    if reader.info().animation_control.is_some() || reader.output_buffer_size() != Some(n) {
        return Err(ImageError::Invalid);
    }
    let mut pixels = vec![0; n];
    reader
        .next_frame(&mut pixels)
        .map_err(|_| ImageError::Invalid)?;
    Ok(Rgba {
        width,
        height,
        pixels,
    })
}

/// 远程来的 PNG 解码后由我们重新编码：写进本机剪贴板的只有我们自己编的 PNG。返回图片和新的 PNG
pub fn sanitize_remote(data: &[u8]) -> Result<(Rgba, Vec<u8>), ImageError> {
    let image = decode_remote(data)?;
    let png = encode(&image)?;
    Ok((image, png))
}

/// 本机剪贴板里的 PNG（可信）：任何颜色类型、位深都转成 8 位 RGBA；动图只取第一帧。尺寸按上限
pub fn decode_local(data: &[u8]) -> Result<Rgba, ImageError> {
    let mut d = decoder(data);
    d.set_transformations(png::Transformations::normalize_to_color8());
    let info = d.read_header_info().map_err(|_| ImageError::Invalid)?;
    let (width, height) = (info.width, info.height);
    let n = rgba_len(width, height).ok_or(ImageError::TooLarge)?;
    let mut reader = d.read_info().map_err(|_| ImageError::Invalid)?;
    let size = reader.output_buffer_size().ok_or(ImageError::TooLarge)?;
    // 转换以后每像素最多 4 字节，不会比 RGBA 大
    if size > n {
        return Err(ImageError::Invalid);
    }
    let mut buf = vec![0; size];
    let frame = reader
        .next_frame(&mut buf)
        .map_err(|_| ImageError::Invalid)?;
    if (frame.width, frame.height) != (width, height) {
        return Err(ImageError::Invalid);
    }
    let (color, depth) = reader.output_color_type();
    if depth != png::BitDepth::Eight {
        return Err(ImageError::Invalid);
    }
    let px = (width as usize) * (height as usize);
    let line = frame.line_size;
    let channels = match color {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        png::ColorType::Indexed => return Err(ImageError::Invalid),
    };
    if line < width as usize * channels || buf.len() < line * height as usize {
        return Err(ImageError::Invalid);
    }
    let mut pixels = Vec::with_capacity(px * 4);
    for row in buf.chunks_exact(line).take(height as usize) {
        for p in row[..width as usize * channels].chunks_exact(channels) {
            match channels {
                1 => pixels.extend_from_slice(&[p[0], p[0], p[0], 255]),
                2 => pixels.extend_from_slice(&[p[0], p[0], p[0], p[1]]),
                3 => pixels.extend_from_slice(&[p[0], p[1], p[2], 255]),
                _ => pixels.extend_from_slice(p),
            }
        }
    }
    Ok(Rgba {
        width,
        height,
        pixels,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(width: u32, height: u32) -> Rgba {
        let pixels = (0..width * height * 4).map(|i| (i % 251) as u8).collect();
        Rgba {
            width,
            height,
            pixels,
        }
    }

    fn png_of(
        width: u32,
        height: u32,
        color: png::ColorType,
        depth: png::BitDepth,
        data: &[u8],
    ) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, width, height);
        e.set_color(color);
        e.set_depth(depth);
        let mut w = e.write_header().unwrap();
        w.write_image_data(data).unwrap();
        w.finish().unwrap();
        out
    }

    #[test]
    fn round_trip() {
        let img = image(7, 5);
        let png = encode(&img).unwrap();
        assert_eq!(decode_remote(&png).unwrap(), img);
        assert_eq!(decode_local(&png).unwrap(), img);
        let (again, png2) = sanitize_remote(&png).unwrap();
        assert_eq!(again, img);
        assert_eq!(decode_remote(&png2).unwrap(), img);
    }

    #[test]
    fn limits() {
        assert_eq!(rgba_len(0, 1), None);
        assert_eq!(rgba_len(MAX_SIDE + 1, 1), None);
        assert_eq!(rgba_len(MAX_SIDE, 1), Some(MAX_SIDE as usize * 4));
        // 单边没超，像素数据超了 64 MiB
        assert_eq!(rgba_len(MAX_SIDE, MAX_SIDE), None);
        assert_eq!(rgba_len(4096, 4096), Some(MAX_RGBA_BYTES));
        assert_eq!(rgba_len(4097, 4096), None);
        assert_eq!(
            encode(&Rgba {
                width: 0,
                height: 0,
                pixels: vec![]
            }),
            Err(ImageError::TooLarge)
        );
        // 像素个数和尺寸对不上
        assert_eq!(
            encode(&Rgba {
                width: 2,
                height: 2,
                pixels: vec![0; 3]
            }),
            Err(ImageError::Invalid)
        );
        assert_eq!(
            decode_remote(&vec![0; MAX_PNG_BYTES + 1]),
            Err(ImageError::TooLarge)
        );
    }

    /// 头里声称的尺寸超限：不分配像素就拒绝
    #[test]
    fn rejects_huge_header_without_decoding() {
        // 1 × 20000 的灰度图，数据很小
        let png = png_of(
            1,
            20_000,
            png::ColorType::Rgba,
            png::BitDepth::Eight,
            &vec![0; 20_000 * 4],
        );
        assert_eq!(decode_remote(&png), Err(ImageError::TooLarge));
        assert_eq!(decode_local(&png), Err(ImageError::TooLarge));
    }

    /// 远程来的只认 RGBA8
    #[test]
    fn remote_only_takes_rgba8() {
        let rgb = png_of(2, 2, png::ColorType::Rgb, png::BitDepth::Eight, &[9; 12]);
        assert_eq!(decode_remote(&rgb), Err(ImageError::Invalid));
        let rgba16 = png_of(1, 1, png::ColorType::Rgba, png::BitDepth::Sixteen, &[1; 8]);
        assert_eq!(decode_remote(&rgba16), Err(ImageError::Invalid));
        assert_eq!(decode_remote(b"not a png"), Err(ImageError::Invalid));
        // 截断的
        let ok = encode(&image(3, 3)).unwrap();
        assert_eq!(decode_remote(&ok[..ok.len() / 2]), Err(ImageError::Invalid));
    }

    /// 本机的各种格式都转成 RGBA8
    #[test]
    fn local_converts_to_rgba8() {
        let gray = png_of(
            2,
            1,
            png::ColorType::Grayscale,
            png::BitDepth::Eight,
            &[10, 20],
        );
        assert_eq!(
            decode_local(&gray).unwrap().pixels,
            vec![10, 10, 10, 255, 20, 20, 20, 255]
        );
        let ga = png_of(
            1,
            1,
            png::ColorType::GrayscaleAlpha,
            png::BitDepth::Eight,
            &[7, 8],
        );
        assert_eq!(decode_local(&ga).unwrap().pixels, vec![7, 7, 7, 8]);
        let rgb = png_of(
            1,
            2,
            png::ColorType::Rgb,
            png::BitDepth::Eight,
            &[1, 2, 3, 4, 5, 6],
        );
        assert_eq!(
            decode_local(&rgb).unwrap().pixels,
            vec![1, 2, 3, 255, 4, 5, 6, 255]
        );
        // 16 位取高字节
        let rgba16 = png_of(
            1,
            1,
            png::ColorType::Rgba,
            png::BitDepth::Sixteen,
            &[0xAB, 0, 0xCD, 0, 0x12, 0, 0xFF, 0xFF],
        );
        assert_eq!(
            decode_local(&rgba16).unwrap().pixels,
            vec![0xAB, 0xCD, 0x12, 0xFF]
        );
        // 1 位灰度展开成 8 位
        let bits = png_of(
            8,
            1,
            png::ColorType::Grayscale,
            png::BitDepth::One,
            &[0b1000_0000],
        );
        let px = decode_local(&bits).unwrap().pixels;
        assert_eq!(&px[..4], &[255, 255, 255, 255]);
        assert_eq!(&px[4..8], &[0, 0, 0, 255]);
        // 转好以后能编成被控端认的
        let back = encode(&decode_local(&rgb).unwrap()).unwrap();
        assert!(decode_remote(&back).is_ok());
    }

    #[test]
    fn debug_has_no_pixels() {
        let s = format!("{:?}", image(2, 2));
        assert!(s.contains("width") && !s.contains("pixels"));
    }
}
