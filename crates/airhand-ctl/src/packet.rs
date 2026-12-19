//! 媒体包（画面、光标、声音）的解析和检查。
//!
//! 格式照 airhand 的 `airhand_proto::media`（vendor/airhand/airhand-proto/src/media.rs 开头的表）：
//! 头的定长部分 24 字节（小端），第 3 个字节是**头的长度**，负载从那里开始；头可以比 24 长（后面是
//! 「类型、长度、值」的扩展），不认识的扩展跳过。这里自己写一份解析而不用它的 `VideoHeader::decode`，
//! 是为了把我们要的上限（尺寸、字节数、槽位）一起查掉，并且有自己的测试；两边是否一致由
//! 测试里拿 airhand 的编码函数造包来对照。
//!
//! 包来自远程电脑，当不可信输入：不 panic、不越界、不按对方给的数字分配内存。
//! 查不过的包返回 [`PacketError`]，由调用方丢掉（画面包还要替界面确认并要关键帧，见 `lib.rs`）。

use std::fmt;

/// 头的定长部分，也是头最短的长度
pub const HEADER_LEN: usize = 24;
/// 画面宽高上限（和桌面端解码器 `stream::video::MAX_DIMENSION` 一致）
pub const MAX_DIMENSION: u16 = 8192;
/// 一帧码流的上限（和桌面端解码器 `stream::video::MAX_FRAME_BYTES` 一致）。airhand 自己的上限是 32 MiB
pub const MAX_VIDEO_BYTES: usize = 16 * 1024 * 1024;
/// 光标图像的边长上限。Windows 的光标最大 256，留一倍余量
pub const MAX_CURSOR_DIMENSION: u16 = 512;
/// 光标形状的槽位数（airhand 的 `CURSOR_SLOTS`）
pub const CURSOR_SLOTS: u8 = airhand_proto::session::CURSOR_SLOTS;
/// 一个 Opus 包的上限（airhand 的 `MAX_OPUS_PACKET`，放得进一个数据报）
pub const MAX_OPUS_BYTES: usize = airhand_proto::media::MAX_OPUS_PACKET;
/// 画面最多几路（多屏，airhand 的 `MAX_STREAMS`）
pub const MAX_STREAMS: u8 = airhand_proto::MAX_STREAMS;

/// 扩展：参考帧（u32 LE）
const EXT_REFERENCE: u8 = 1;

const KIND_VIDEO: u8 = 1;
const KIND_CURSOR: u8 = 2;
const KIND_AUDIO: u8 = 3;

const FLAG_KEY: u8 = 1;
const FLAG_START: u8 = 1;
const FLAG_VISIBLE: u8 = 1;
const FLAG_SHAPE: u8 = 2;
const FLAG_CACHED: u8 = 4;
const FLAG_IN_FRAME: u8 = 8;

/// 画面的编码格式（头的第 2 个字节）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc,
    Av1,
    /// 对方版本新增的格式：照常确认，不送进解码器
    Unknown(u8),
}

impl VideoCodec {
    fn from_code(code: u8) -> Self {
        match code {
            0 => Self::H264,
            1 => Self::Hevc,
            2 => Self::Av1,
            n => Self::Unknown(n),
        }
    }
}

impl fmt::Display for VideoCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::H264 => f.write_str("H.264"),
            Self::Hevc => f.write_str("HEVC"),
            Self::Av1 => f.write_str("AV1"),
            Self::Unknown(n) => write!(f, "未知({n})"),
        }
    }
}

/// 一帧画面：头里的信息和码流（H.264 / HEVC 是 Annex-B，关键帧前面带着参数集；AV1 是 OBU）
pub struct VideoFrame {
    pub codec: VideoCodec,
    /// 头里标的关键帧
    pub key: bool,
    /// 这一路里的帧序号，确认时用
    pub seq: u32,
    /// 第几路画面（多屏时每个显示器一路）
    pub stream: u8,
    pub width: u16,
    pub height: u16,
    /// 采集时间（微秒，远程电脑的时钟，只能和同一会话里的别的采集时间比）
    pub capture_us: u64,
    /// 参考帧扩展：这一帧只依赖这一帧（airhand 已经按它挑掉了解不了的帧，这里只是带出来）
    pub reference: Option<u32>,
    packet: Vec<u8>,
    header_len: usize,
}

impl VideoFrame {
    /// 码流（不含头）
    pub fn bitstream(&self) -> &[u8] {
        &self.packet[self.header_len..]
    }

    /// 取出码流（不含头）。会把码流往前挪一次，不另外分配
    pub fn into_bitstream(mut self) -> Vec<u8> {
        self.packet.drain(..self.header_len);
        self.packet
    }
}

impl fmt::Debug for VideoFrame {
    // 不打印码流
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VideoFrame")
            .field("codec", &self.codec)
            .field("key", &self.key)
            .field("seq", &self.seq)
            .field("stream", &self.stream)
            .field("size", &(self.width, self.height))
            .field("bytes", &self.bitstream().len())
            .finish()
    }
}

/// 远程电脑的指针显示成什么样
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorVisibility {
    /// 藏起来了（游戏里转视角等）：应改发相对移动
    Hidden,
    /// 显示着：本机用它的形状画指针
    Shown,
    /// 显示着，但已经画在画面里了（软件光标）：照常发绝对坐标
    InFrame,
}

/// 新的指针形状
#[derive(Clone, PartialEq, Eq)]
pub struct CursorImage {
    pub width: u16,
    pub height: u16,
    /// 热点，已经限制在图像范围内
    pub hot_x: u16,
    pub hot_y: u16,
    /// RGBA8，非预乘，长度正好是 宽 × 高 × 4
    pub rgba: Vec<u8>,
}

impl fmt::Debug for CursorImage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CursorImage")
            .field("size", &(self.width, self.height))
            .field("hot", &(self.hot_x, self.hot_y))
            .finish()
    }
}

/// 形状换成了什么
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CursorShape {
    /// 没变
    Unchanged,
    /// 换成槽位里已有的形状
    Cached { slot: u8 },
    /// 新形状：存进这个槽位（替换原来的）并换成它
    New { slot: u8, image: CursorImage },
}

/// 指针的变化。槽位只在一个会话里有效，重连之后要清空
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorUpdate {
    pub visibility: CursorVisibility,
    pub shape: CursorShape,
}

/// 一个声音包：Opus 48 kHz 立体声，每包 20 ms
#[derive(Clone, PartialEq, Eq)]
pub struct AudioPacket {
    pub seq: u32,
    /// 静音之后（或刚开始收听时）的第一包
    pub start: bool,
    pub capture_us: u64,
    pub opus: Vec<u8>,
}

impl fmt::Debug for AudioPacket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AudioPacket")
            .field("seq", &self.seq)
            .field("start", &self.start)
            .field("bytes", &self.opus.len())
            .finish()
    }
}

/// 解析好的媒体包
#[derive(Debug)]
pub enum Packet {
    Video(VideoFrame),
    Cursor(CursorUpdate),
    Audio(AudioPacket),
}

/// 包不合格的原因（只给日志看）
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PacketError {
    #[error("包太短（{0} 字节）")]
    TooShort(usize),
    #[error("头的长度 {header} 不合法（包长 {len}）")]
    HeaderLength { header: usize, len: usize },
    #[error("不认识的包类型 {0}")]
    UnknownKind(u8),
    #[error("画面第 {stream} 路超出上限")]
    Stream { stream: u8 },
    #[error("画面尺寸 {width}×{height} 不合法")]
    Dimensions { width: u16, height: u16 },
    #[error("画面没有码流")]
    Empty,
    #[error("画面码流过大（{0} 字节）")]
    VideoTooLarge(usize),
    #[error("光标槽位 {0} 超出上限")]
    CursorSlot(u8),
    #[error("光标尺寸 {width}×{height} 不合法")]
    CursorDimensions { width: u16, height: u16 },
    #[error("光标图像长度 {got} 与尺寸不符（应为 {want}）")]
    CursorImage { got: usize, want: usize },
    #[error("声音包长度 {0} 不合法")]
    AudioLength(usize),
}

/// 画面包查不过时，头里能读出来的那部分：调用方据此替界面确认这一帧、要关键帧
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RejectedVideo {
    pub stream: u8,
    pub seq: u32,
}

/// 解析失败：原因，以及（画面包时）能读出来的序号
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejected {
    pub error: PacketError,
    pub video: Option<RejectedVideo>,
}

fn u16_at(b: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([b[i], b[i + 1]])
}

fn u32_at(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}

fn u64_at(b: &[u8], i: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[i..i + 8]);
    u64::from_le_bytes(a)
}

/// 头的长度（第 3 个字节）：小于 24 或超出包长的不合法
pub fn header_len(packet: &[u8]) -> Result<usize, PacketError> {
    if packet.len() < HEADER_LEN {
        return Err(PacketError::TooShort(packet.len()));
    }
    let n = packet[3] as usize;
    if n < HEADER_LEN || n > packet.len() {
        return Err(PacketError::HeaderLength {
            header: n,
            len: packet.len(),
        });
    }
    Ok(n)
}

/// 头里的扩展（24 字节之后到头的末尾）：`(类型, 值)`。长度超出头的那一项和它之后的都不要
fn extensions(ext: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    let mut rest = ext;
    std::iter::from_fn(move || {
        let [t, l, tail @ ..] = rest else {
            return None;
        };
        let value = tail.get(..*l as usize)?;
        rest = &tail[*l as usize..];
        Some((*t, value))
    })
}

/// 解析一个媒体包（airhand 交给界面的那种：头 + 负载，没有长度前缀）
pub fn parse(packet: Vec<u8>) -> Result<Packet, Rejected> {
    let plain = |error| Rejected { error, video: None };
    let hlen = header_len(&packet).map_err(plain)?;
    match packet[0] {
        KIND_VIDEO => parse_video(packet, hlen),
        KIND_CURSOR => parse_cursor(&packet, hlen)
            .map(Packet::Cursor)
            .map_err(plain),
        KIND_AUDIO => parse_audio(&packet, hlen).map(Packet::Audio).map_err(plain),
        k => Err(plain(PacketError::UnknownKind(k))),
    }
}

fn parse_video(packet: Vec<u8>, hlen: usize) -> Result<Packet, Rejected> {
    let h = &packet[..hlen];
    let stream = h[12];
    let seq = u32_at(h, 4);
    let reject = |error| Rejected {
        error,
        video: Some(RejectedVideo { stream, seq }),
    };
    if stream >= MAX_STREAMS {
        // 不存在的那一路没法确认
        return Err(Rejected {
            error: PacketError::Stream { stream },
            video: None,
        });
    }
    let (width, height) = (u16_at(h, 8), u16_at(h, 10));
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(reject(PacketError::Dimensions { width, height }));
    }
    let body = packet.len() - hlen;
    if body == 0 {
        return Err(reject(PacketError::Empty));
    }
    if body > MAX_VIDEO_BYTES {
        return Err(reject(PacketError::VideoTooLarge(body)));
    }
    let key = h[1] & FLAG_KEY != 0;
    let reference = if key {
        None
    } else {
        extensions(&h[HEADER_LEN..])
            .find(|(t, v)| *t == EXT_REFERENCE && v.len() == 4)
            .map(|(_, v)| u32_at(v, 0))
    };
    Ok(Packet::Video(VideoFrame {
        codec: VideoCodec::from_code(h[2]),
        key,
        seq,
        stream,
        width,
        height,
        capture_us: u64_at(h, 16),
        reference,
        packet,
        header_len: hlen,
    }))
}

fn parse_cursor(packet: &[u8], hlen: usize) -> Result<CursorUpdate, PacketError> {
    let h = &packet[..hlen];
    let flags = h[1];
    let visibility = if flags & FLAG_VISIBLE == 0 {
        CursorVisibility::Hidden
    } else if flags & FLAG_IN_FRAME != 0 {
        CursorVisibility::InFrame
    } else {
        CursorVisibility::Shown
    };
    let slot = h[2];
    let shape = if flags & FLAG_SHAPE != 0 {
        if slot >= CURSOR_SLOTS {
            return Err(PacketError::CursorSlot(slot));
        }
        let (width, height) = (u16_at(h, 8), u16_at(h, 10));
        if width == 0
            || height == 0
            || width > MAX_CURSOR_DIMENSION
            || height > MAX_CURSOR_DIMENSION
        {
            return Err(PacketError::CursorDimensions { width, height });
        }
        let want = usize::from(width) * usize::from(height) * 4;
        let rgba = &packet[hlen..];
        if rgba.len() != want {
            return Err(PacketError::CursorImage {
                got: rgba.len(),
                want,
            });
        }
        CursorShape::New {
            slot,
            image: CursorImage {
                width,
                height,
                hot_x: u16_at(h, 12).min(width - 1),
                hot_y: u16_at(h, 14).min(height - 1),
                rgba: rgba.to_vec(),
            },
        }
    } else if flags & FLAG_CACHED != 0 {
        if slot >= CURSOR_SLOTS {
            return Err(PacketError::CursorSlot(slot));
        }
        CursorShape::Cached { slot }
    } else {
        CursorShape::Unchanged
    };
    Ok(CursorUpdate { visibility, shape })
}

fn parse_audio(packet: &[u8], hlen: usize) -> Result<AudioPacket, PacketError> {
    let h = &packet[..hlen];
    let opus = &packet[hlen..];
    if opus.is_empty() || opus.len() > MAX_OPUS_BYTES {
        return Err(PacketError::AudioLength(opus.len()));
    }
    Ok(AudioPacket {
        seq: u32_at(h, 4),
        start: h[1] & FLAG_START != 0,
        capture_us: u64_at(h, 16),
        opus: opus.to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use airhand_proto::media::{self, CursorSlot, CursorState};
    use airhand_proto::session::{Codec, CursorShape as Shape, CursorVisibility as Vis};

    fn video_header(codec: Codec, key: bool, reference: Option<u32>) -> Vec<u8> {
        media::VideoHeader {
            seq: 77,
            stream: 1,
            key,
            codec,
            width: 2560,
            height: 1440,
            capture_us: 123_456_789,
            reference,
        }
        .encode()
        .to_vec()
    }

    fn video(packet: Vec<u8>) -> VideoFrame {
        match parse(packet) {
            Ok(Packet::Video(v)) => v,
            other => panic!("不是画面包：{other:?}"),
        }
    }

    fn rejected(packet: Vec<u8>) -> Rejected {
        match parse(packet) {
            Err(r) => r,
            Ok(p) => panic!("应当不合格：{p:?}"),
        }
    }

    /// 和 airhand 自己的编码函数造出的包对照：24 字节头的关键帧
    #[test]
    fn video_keyframe_matches_airhand() {
        let mut p = video_header(Codec::H265, true, None);
        assert_eq!(p.len(), HEADER_LEN);
        p.extend_from_slice(&[0, 0, 0, 1, 0x40, 1]);
        let v = video(p);
        assert_eq!(v.codec, VideoCodec::Hevc);
        assert!(v.key);
        assert_eq!(
            (v.seq, v.stream, v.width, v.height, v.capture_us),
            (77, 1, 2560, 1440, 123_456_789)
        );
        assert_eq!(v.reference, None);
        assert_eq!(v.bitstream(), &[0, 0, 0, 1, 0x40, 1]);
        assert_eq!(v.into_bitstream(), vec![0, 0, 0, 1, 0x40, 1]);
    }

    /// 头长不是 24：带参考帧扩展的增量帧（30 字节），负载从头的长度处开始
    #[test]
    fn video_with_extension_header() {
        let mut p = video_header(Codec::H264, false, Some(70));
        assert_eq!(p[3], 30);
        p.extend_from_slice(&[9, 9, 9]);
        let v = video(p);
        assert_eq!(v.reference, Some(70));
        assert_eq!(v.bitstream(), &[9, 9, 9]);
    }

    /// 以后的版本在头里加了不认识的扩展、头变得更长：跳过不认识的，认识的照读
    #[test]
    fn unknown_extensions_and_longer_header() {
        let mut p = video_header(Codec::H264, false, None);
        p.extend_from_slice(&[9, 3, 0xaa, 0xbb, 0xcc, EXT_REFERENCE, 4, 5, 0, 0, 0, 0xee]);
        p[3] = p.len() as u8;
        p.extend_from_slice(&[1, 2]);
        let v = video(p);
        assert_eq!(v.reference, Some(5));
        assert_eq!(v.bitstream(), &[1, 2]);
        // 扩展长度超出头：之后的都不要，不越界
        let mut p = video_header(Codec::H264, false, None);
        p.extend_from_slice(&[EXT_REFERENCE, 200, 1]);
        p[3] = p.len() as u8;
        p.push(7);
        let v = video(p);
        assert_eq!(v.reference, None);
        assert_eq!(v.bitstream(), &[7]);
        // 关键帧带着参考帧扩展也不算
        let mut p = video_header(Codec::H264, true, None);
        p.extend_from_slice(&[EXT_REFERENCE, 4, 5, 0, 0, 0]);
        p[3] = p.len() as u8;
        p.push(7);
        assert_eq!(video(p).reference, None);
    }

    #[test]
    fn unknown_codec_is_parsed_for_the_ack() {
        let mut p = video_header(Codec::H264, true, None);
        p[2] = 42;
        p.push(1);
        assert_eq!(video(p).codec, VideoCodec::Unknown(42));
    }

    #[test]
    fn truncated_and_bad_header_lengths() {
        // 不足 24 字节
        for n in [0, 1, 3, 4, 23] {
            let p = video_header(Codec::H264, true, None)[..n].to_vec();
            assert_eq!(rejected(p).error, PacketError::TooShort(n));
        }
        // 头长小于 24
        let mut p = video_header(Codec::H264, true, None);
        p.push(1);
        p[3] = 20;
        assert!(matches!(
            rejected(p).error,
            PacketError::HeaderLength { header: 20, .. }
        ));
        // 头长超出包
        let mut p = video_header(Codec::H264, true, None);
        p[3] = 255;
        assert!(matches!(
            rejected(p).error,
            PacketError::HeaderLength { header: 255, .. }
        ));
        // 带扩展的增量帧被截在头的中间
        let p = video_header(Codec::H264, false, Some(3));
        let short = p[..27].to_vec();
        assert!(matches!(
            rejected(short).error,
            PacketError::HeaderLength {
                header: 30,
                len: 27
            }
        ));
    }

    #[test]
    fn bad_video_values() {
        // 不认识的包类型
        let mut p = video_header(Codec::H264, true, None);
        p[0] = 9;
        assert_eq!(rejected(p).error, PacketError::UnknownKind(9));
        // 尺寸为 0、超过上限：能读出序号，交给调用方确认
        for (w, h) in [(0u16, 1080u16), (1920, 0), (8193, 1080), (1920, 65535)] {
            let mut p = video_header(Codec::H264, true, None);
            p[8..10].copy_from_slice(&w.to_le_bytes());
            p[10..12].copy_from_slice(&h.to_le_bytes());
            p.push(1);
            let r = rejected(p);
            assert_eq!(
                r.error,
                PacketError::Dimensions {
                    width: w,
                    height: h
                }
            );
            assert_eq!(r.video, Some(RejectedVideo { stream: 1, seq: 77 }));
        }
        // 没有码流
        let r = rejected(video_header(Codec::H264, true, None));
        assert_eq!(r.error, PacketError::Empty);
        assert!(r.video.is_some());
        // 不存在的那一路：不能确认
        let mut p = video_header(Codec::H264, true, None);
        p[12] = MAX_STREAMS;
        p.push(1);
        let r = rejected(p);
        assert_eq!(
            r.error,
            PacketError::Stream {
                stream: MAX_STREAMS
            }
        );
        assert_eq!(r.video, None);
        // 码流过大
        let mut p = video_header(Codec::H264, true, None);
        p.resize(HEADER_LEN + MAX_VIDEO_BYTES + 1, 0);
        assert_eq!(
            rejected(p).error,
            PacketError::VideoTooLarge(MAX_VIDEO_BYTES + 1)
        );
    }

    fn cursor(state: &CursorState) -> CursorUpdate {
        match parse(media::cursor_packet(state)) {
            Ok(Packet::Cursor(c)) => c,
            other => panic!("不是光标包：{other:?}"),
        }
    }

    fn shape(w: u16, h: u16, hot: (u16, u16)) -> Shape {
        Shape {
            width: w,
            height: h,
            hot_x: hot.0,
            hot_y: hot.1,
            rgba: vec![7; usize::from(w) * usize::from(h) * 4],
        }
    }

    /// 光标包：和 airhand 的 `cursor_packet` 造出的包对照
    #[test]
    fn cursor_packets_match_airhand() {
        let c = cursor(&CursorState {
            visibility: Vis::Shown,
            shape: Some(CursorSlot {
                slot: 5,
                image: Some(shape(32, 48, (3, 40))),
            }),
        });
        assert_eq!(c.visibility, CursorVisibility::Shown);
        let CursorShape::New { slot: 5, image } = c.shape else {
            panic!("{c:?}")
        };
        assert_eq!(
            (image.width, image.height, image.hot_x, image.hot_y),
            (32, 48, 3, 40)
        );
        assert_eq!(image.rgba.len(), 32 * 48 * 4);

        let c = cursor(&CursorState {
            visibility: Vis::InFrame,
            shape: Some(CursorSlot {
                slot: 31,
                image: None,
            }),
        });
        assert_eq!(
            c,
            CursorUpdate {
                visibility: CursorVisibility::InFrame,
                shape: CursorShape::Cached { slot: 31 }
            }
        );

        let c = cursor(&CursorState {
            visibility: Vis::Hidden,
            shape: None,
        });
        assert_eq!(
            c,
            CursorUpdate {
                visibility: CursorVisibility::Hidden,
                shape: CursorShape::Unchanged
            }
        );
        // 对方版本新增的可见性：照常显示
        let c = cursor(&CursorState {
            visibility: Vis::Unknown(9),
            shape: None,
        });
        assert_eq!(c.visibility, CursorVisibility::Shown);
    }

    #[test]
    fn bad_cursor_packets() {
        let new = |slot: u8, s: Shape| {
            media::cursor_packet(&CursorState {
                visibility: Vis::Shown,
                shape: Some(CursorSlot {
                    slot,
                    image: Some(s),
                }),
            })
        };
        // 槽位超出
        assert_eq!(
            rejected(new(CURSOR_SLOTS, shape(8, 8, (0, 0)))).error,
            PacketError::CursorSlot(CURSOR_SLOTS)
        );
        let cached = media::cursor_packet(&CursorState {
            visibility: Vis::Shown,
            shape: Some(CursorSlot {
                slot: 200,
                image: None,
            }),
        });
        assert_eq!(rejected(cached).error, PacketError::CursorSlot(200));
        // 尺寸过大
        let big = MAX_CURSOR_DIMENSION + 1;
        assert!(matches!(
            rejected(new(0, shape(big, 1, (0, 0)))).error,
            PacketError::CursorDimensions { .. }
        ));
        // 图像比尺寸短（截断）、长
        let mut p = new(0, shape(8, 8, (0, 0)));
        p.pop();
        assert_eq!(
            rejected(p).error,
            PacketError::CursorImage {
                got: 255,
                want: 256
            }
        );
        let mut p = new(0, shape(8, 8, (0, 0)));
        p.push(0);
        assert_eq!(
            rejected(p).error,
            PacketError::CursorImage {
                got: 257,
                want: 256
            }
        );
        // 尺寸为 0：先查尺寸
        let mut p = new(0, shape(8, 8, (0, 0)));
        p[8] = 0;
        assert!(matches!(
            rejected(p).error,
            PacketError::CursorDimensions { width: 0, .. }
        ));
        // 热点超出图像：限制在图像里
        let c = cursor(&CursorState {
            visibility: Vis::Shown,
            shape: Some(CursorSlot {
                slot: 1,
                image: Some(shape(16, 16, (500, 16))),
            }),
        });
        let CursorShape::New { image, .. } = c.shape else {
            panic!()
        };
        assert_eq!((image.hot_x, image.hot_y), (15, 15));
    }

    #[test]
    fn audio_packets() {
        let h = media::AudioHeader {
            seq: 9,
            start: true,
            capture_us: 42,
        }
        .encode();
        let mut p = h.to_vec();
        p.extend_from_slice(&[0xfc, 1, 2]);
        match parse(p) {
            Ok(Packet::Audio(a)) => {
                assert_eq!((a.seq, a.start, a.capture_us), (9, true, 42));
                assert_eq!(a.opus, vec![0xfc, 1, 2]);
            }
            other => panic!("{other:?}"),
        }
        // 空包、过大
        assert_eq!(rejected(h.to_vec()).error, PacketError::AudioLength(0));
        let mut p = h.to_vec();
        p.resize(HEADER_LEN + MAX_OPUS_BYTES + 1, 0);
        assert_eq!(
            rejected(p).error,
            PacketError::AudioLength(MAX_OPUS_BYTES + 1)
        );
    }
}
