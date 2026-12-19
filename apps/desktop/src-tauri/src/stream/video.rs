//! 串流画面的解码：收 Annex B 的 H.264 / HEVC 帧，用 macOS 自带的 VideoToolbox 硬解成 NV12 的 CVPixelBuffer，
//! 原样交给显示（`view.rs` 直接把它当 Metal 纹理用，不拷贝）。
//!
//! - **一个解码线程**：`VideoDecoder::submit` 只把帧放进有界队列就返回，不等解码；解出的画面交给 [`FrameSink`]
//!   （显示那头只留最新一帧）。解码和显示互不等待。
//! - **宁可丢旧帧**：队列满了说明解码跟不上，整队丢掉，等下一个关键帧再接着解（后面的 P 帧引用的画面已经没了，
//!   硬解只会花屏），并通知调用方「要关键帧」。解码出错也一样。
//! - **码流是不可信输入**：不 panic、不越界；画面宽高上限 8192、一帧数据上限 16 MiB、参数集个数有上限；
//!   系统调用的结果都检查。参数集或分辨率变了重建解码会话。
//!
//! 远程桌面的 H.264 解码在 `src/h264.rs`，那边要按 ironrdp 的接口交出 Y、U、V 三个平面；这里要零拷贝交出
//! CVPixelBuffer、还要 HEVC 和异步线程，所以分开写，NAL 拆分这类小段逻辑两边各有一份。

use std::collections::VecDeque;
use std::fmt;
use std::time::Instant;

/// 画面宽高上限。超过的只可能是坏码流想让解码器分配巨量内存
pub const MAX_DIMENSION: i32 = 8192;
/// 一帧（一个 access unit）的数据上限。2560 × 1440 的关键帧通常几百 KB，8K 高码率也到不了这么大
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// 一帧里每种参数集最多几个。正常码流各一个，上限只防止恶意码流塞进成千上万个
const MAX_PARAMETER_SETS: usize = 16;
/// 解码队列最多排几帧。正常情况下解一帧 2～3 毫秒，几乎不排队；排满说明解码卡住了
pub const QUEUE_CAPACITY: usize = 8;

/// 视频编码格式（AV1 以后再加：VideoToolbox 只在 M3 以后的芯片上能硬解）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Codec {
    H264,
    Hevc,
}

/// 收到的一帧（一个 access unit），Annex B 格式（起始码分隔），关键帧前面带着参数集
pub struct EncodedFrame {
    pub codec: Codec,
    pub data: Vec<u8>,
    /// 协议层标的帧类型。只作参考，是不是关键帧以 NAL 类型为准
    pub keyframe: bool,
    /// 协议层给的帧号，原样带到解出的画面上
    pub number: u32,
    /// 这一帧的数据收齐的时刻，用来算「收到 → 上屏」的延迟
    pub received: Instant,
}

impl fmt::Debug for EncodedFrame {
    // 不打印画面数据
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EncodedFrame")
            .field("codec", &self.codec)
            .field("bytes", &self.data.len())
            .field("keyframe", &self.keyframe)
            .field("number", &self.number)
            .finish()
    }
}

/// YCbCr 转 RGB 用哪套系数（码流 VUI 里的 matrix_coefficients）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Matrix {
    Bt601,
    Bt709,
    /// BT.2020 非恒定亮度。不做 HDR：传输特性一律按 SDR 处理，只换系数
    Bt2020,
}

/// 画面的颜色信息：系数和范围（有限范围 16～235 / 全范围 0～255）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ColorInfo {
    pub matrix: Matrix,
    pub full_range: bool,
}

impl ColorInfo {
    /// 码流没写系数时按画面高度猜：高清（720 行及以上）按 BT.709，标清按 BT.601，和常见播放器一致
    pub fn guess(height: i32, full_range: bool) -> Self {
        let matrix = if height >= 720 { Matrix::Bt709 } else { Matrix::Bt601 };
        Self { matrix, full_range }
    }

    /// NV12 采样值（Y、Cb、Cr 都按纹理读出的 0～1）换成 RGB（0～1）的仿射变换，三行分别对应 R、G、B：
    /// `out = row[0]·Y + row[1]·Cb + row[2]·Cr + row[3]`。显示的着色器原样使用
    pub fn rgb_transform(&self) -> [[f32; 4]; 3] {
        let (kr, kb) = match self.matrix {
            Matrix::Bt601 => (0.299_f64, 0.114_f64),
            Matrix::Bt709 => (0.2126, 0.0722),
            Matrix::Bt2020 => (0.2627, 0.0593),
        };
        let kg = 1.0 - kr - kb;
        // Y' = (Y - y0)·ys，C' = (C - c0)·cs（8 位采样值按 /255 归一化后的纹理值）
        let (y0, ys, cs) = if self.full_range {
            (0.0, 1.0, 1.0)
        } else {
            (16.0 / 255.0, 255.0 / 219.0, 255.0 / 224.0)
        };
        let c0 = 128.0 / 255.0;
        // R = Y' + 2(1-Kr)·Cr'；B = Y' + 2(1-Kb)·Cb'；G = Y' - 2Kb(1-Kb)/Kg·Cb' - 2Kr(1-Kr)/Kg·Cr'
        let r_cr = 2.0 * (1.0 - kr);
        let b_cb = 2.0 * (1.0 - kb);
        let g_cb = -2.0 * kb * (1.0 - kb) / kg;
        let g_cr = -2.0 * kr * (1.0 - kr) / kg;
        let row = |cb: f64, cr: f64| -> [f32; 4] {
            let a = ys;
            let b = cb * cs;
            let c = cr * cs;
            let d = -y0 * ys - c0 * (b + c);
            [a as f32, b as f32, c as f32, d as f32]
        };
        [row(0.0, r_cr), row(g_cb, g_cr), row(b_cb, 0.0)]
    }
}

/// 调用方要处理的事
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VideoEvent {
    /// 请对方尽快发一个关键帧。之前的帧已丢，等关键帧期间不出画面
    NeedKeyframe,
    /// 画面尺寸变了（第一帧解出来时也报一次）
    Resized { width: i32, height: i32 },
}

/// `submit` 的结果
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Submit {
    /// 进了队列
    Queued,
    /// 没进队列：正在等关键帧而这不是关键帧，或者队列满了整队丢掉了。调用方应请求关键帧
    /// （同一次中断只返回一次 `NeedKeyframe` 事件，这里每次都如实返回）
    NeedKeyframe,
}

/// 累计计数
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VideoStats {
    /// 交进来的帧数和字节数
    pub received: u64,
    pub bytes: u64,
    /// 解出来交给显示的帧数
    pub decoded: u64,
    /// 没解就丢掉的帧数（队列满、等关键帧）
    pub dropped: u64,
    /// 解码失败的次数
    pub errors: u64,
}

/// 解码失败的原因（给日志看；对调用方来说都是「要关键帧」）
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum VideoError {
    #[error("本机不支持高性能模式的画面解码")]
    Unsupported,
    #[error("无法解码画面：{0}")]
    Invalid(String),
    #[error("画面解码失败：{0}")]
    Decoder(String),
}

// ---------------------------------------------------------------- NAL 单元

/// Annex B 码流里的 NAL 单元（不含起始码）。第一个起始码之前的内容不属于任何单元，丢掉
pub fn nal_units(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut rest = find_start_code(data).map_or(&[][..], |(_, after)| after);
    std::iter::from_fn(move || {
        while !rest.is_empty() {
            let (unit, tail) = find_start_code(rest).unwrap_or((rest, &[]));
            rest = tail;
            // 4 字节起始码多出的 0 和填充的 0 都落在上一个单元末尾；单元本身不会以 0 结尾
            let end = unit.iter().rposition(|&byte| byte != 0).map_or(0, |last| last + 1);
            if end > 0 {
                return Some(&unit[..end]);
            }
        }
        None
    })
}

/// 找 `00 00 01`，返回它前面和后面的内容
fn find_start_code(data: &[u8]) -> Option<(&[u8], &[u8])> {
    let at = data.windows(3).position(|window| window == [0, 0, 1])?;
    Some((&data[..at], &data[at + 3..]))
}

/// 一个 NAL 单元是什么
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NalKind {
    /// HEVC 的 VPS
    Vps,
    Sps,
    Pps,
    /// 图像数据；`key` 表示关键帧（H.264 的 IDR，HEVC 的 IRAP）
    Slice { key: bool },
    /// AUD、SEI 之类，解码用不到
    Other,
}

pub fn nal_kind(codec: Codec, unit: &[u8]) -> NalKind {
    let Some(&header) = unit.first() else {
        return NalKind::Other;
    };
    // forbidden_zero_bit 置位的单元按规范是坏的
    if header & 0x80 != 0 {
        return NalKind::Other;
    }
    match codec {
        Codec::H264 => match header & 0x1f {
            7 => NalKind::Sps,
            8 => NalKind::Pps,
            kind @ 1..=5 => NalKind::Slice { key: kind == 5 },
            _ => NalKind::Other,
        },
        Codec::Hevc => {
            // HEVC 的头有两个字节，类型在第一个字节的 1～6 位
            if unit.len() < 2 {
                return NalKind::Other;
            }
            match (header >> 1) & 0x3f {
                32 => NalKind::Vps,
                33 => NalKind::Sps,
                34 => NalKind::Pps,
                // 0～31 是图像数据，其中 16～23 是 IRAP（BLA、IDR、CRA 及保留的 IRAP）
                kind @ 0..=31 => NalKind::Slice { key: (16..=23).contains(&kind) },
                _ => NalKind::Other,
            }
        }
    }
}

/// 拆好的一帧：参数集、送给解码器的样本（每个分片前加 4 字节长度）、是不是关键帧
#[derive(Default, Debug)]
pub struct AccessUnit {
    pub vps: Vec<Vec<u8>>,
    pub sps: Vec<Vec<u8>>,
    pub pps: Vec<Vec<u8>>,
    pub sample: Vec<u8>,
    pub key: bool,
}

/// 拆一帧。只检查结构上的限制（大小、参数集个数、有没有图像数据），参数集的内容交给系统去校验
pub fn split_access_unit(codec: Codec, data: &[u8], out: &mut AccessUnit) -> Result<(), VideoError> {
    out.vps.clear();
    out.sps.clear();
    out.pps.clear();
    out.sample.clear();
    out.key = false;
    if data.len() > MAX_FRAME_BYTES {
        return Err(VideoError::Invalid(format!("一帧数据过大（{} 字节）", data.len())));
    }
    for unit in nal_units(data) {
        let sets = match nal_kind(codec, unit) {
            NalKind::Vps => &mut out.vps,
            NalKind::Sps => &mut out.sps,
            NalKind::Pps => &mut out.pps,
            NalKind::Slice { key } => {
                out.key |= key;
                // 上面限制了整帧不超过 16 MiB，长度一定放得进 u32
                let len = u32::try_from(unit.len()).map_err(|_| VideoError::Invalid("分片过大".into()))?;
                out.sample.extend_from_slice(&len.to_be_bytes());
                out.sample.extend_from_slice(unit);
                continue;
            }
            NalKind::Other => continue,
        };
        if sets.len() >= MAX_PARAMETER_SETS {
            return Err(VideoError::Invalid("参数集过多".into()));
        }
        sets.push(unit.to_vec());
    }
    if out.sample.is_empty() {
        return Err(VideoError::Invalid("数据中没有图像分片".into()));
    }
    Ok(())
}

// ---------------------------------------------------------------- 解码队列

/// 解码线程前面的有界队列：满了整队丢掉、改成等关键帧；等关键帧期间非关键帧一律不收。
/// 不碰系统接口，单独测试
pub struct FrameQueue {
    frames: VecDeque<EncodedFrame>,
    capacity: usize,
    /// 在等关键帧：开头、队列溢出、解码出错之后
    waiting_key: bool,
    pub stats: VideoStats,
}

impl FrameQueue {
    pub fn new(capacity: usize) -> Self {
        Self { frames: VecDeque::new(), capacity: capacity.max(1), waiting_key: true, stats: VideoStats::default() }
    }

    /// 放进一帧。返回 `NeedKeyframe` 时这一帧没进队列（溢出时连同排着的一起丢了）
    pub fn push(&mut self, frame: EncodedFrame) -> Submit {
        self.stats.received += 1;
        self.stats.bytes += frame.data.len() as u64;
        if self.waiting_key && !is_keyframe(&frame) {
            self.stats.dropped += 1;
            return Submit::NeedKeyframe;
        }
        if self.frames.len() >= self.capacity {
            // 解码跟不上：排着的帧全是旧的，留着只会越拖越久。关键帧本身可以留下，从它重新开始
            self.stats.dropped += self.frames.len() as u64;
            self.frames.clear();
            if !is_keyframe(&frame) {
                self.stats.dropped += 1;
                self.waiting_key = true;
                return Submit::NeedKeyframe;
            }
        }
        self.waiting_key = false;
        self.frames.push_back(frame);
        Submit::Queued
    }

    pub fn pop(&mut self) -> Option<EncodedFrame> {
        self.frames.pop_front()
    }

    /// 解码出错：丢掉排着的帧，等关键帧
    pub fn reset_to_keyframe(&mut self) {
        self.stats.dropped += self.frames.len() as u64;
        self.frames.clear();
        self.waiting_key = true;
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }
}

/// 以 NAL 类型为准判断关键帧；协议层的标记只在 NAL 也说是关键帧时才算（不信任单方面的标记）
fn is_keyframe(frame: &EncodedFrame) -> bool {
    nal_units(&frame.data).any(|unit| matches!(nal_kind(frame.codec, unit), NalKind::Slice { key: true }))
}

#[cfg(target_os = "macos")]
pub use mac::{DecodedFrame, Decoder, Picture, VideoDecoder};

#[cfg(not(target_os = "macos"))]
mod unsupported {
    use std::sync::Arc;

    use super::{EncodedFrame, Submit, VideoError, VideoEvent, VideoStats};

    /// 其他平台的占位：画面解码只做了 Mac 版
    pub struct DecodedFrame {
        _private: (),
    }

    pub struct VideoDecoder {
        _private: (),
    }

    impl VideoDecoder {
        pub fn start(
            _sink: Arc<dyn super::FrameSink>,
            _events: Box<dyn Fn(VideoEvent) + Send + Sync>,
        ) -> Result<Self, VideoError> {
            Err(VideoError::Unsupported)
        }

        pub fn submit(&self, _frame: EncodedFrame) -> Submit {
            Submit::NeedKeyframe
        }

        pub fn stats(&self) -> VideoStats {
            VideoStats::default()
        }
    }
}
#[cfg(not(target_os = "macos"))]
pub use unsupported::{DecodedFrame, VideoDecoder};

/// 解出的画面交到哪里。显示那头实现（`view::StreamView::sink`），应当只留最新一帧、立刻返回，不能阻塞解码线程
pub trait FrameSink: Send + Sync {
    fn frame(&self, frame: DecodedFrame);
}

/// Mac 的实现：VideoToolbox 解码（同步调用，在解码线程上跑）
#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::ptr::{self, NonNull};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
    use std::thread::JoinHandle;

    use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
    use objc2_core_media::{
        CMBlockBuffer, CMFormatDescription, CMSampleBuffer, CMTime, CMVideoFormatDescriptionCreateFromH264ParameterSets,
        CMVideoFormatDescriptionCreateFromHEVCParameterSets, CMVideoFormatDescriptionGetDimensions,
        kCMBlockBufferAssureMemoryNowFlag, kCMFormatDescriptionExtension_FullRangeVideo,
        kCMFormatDescriptionExtension_YCbCrMatrix, kCMFormatDescriptionYCbCrMatrix_ITU_R_601_4,
        kCMFormatDescriptionYCbCrMatrix_ITU_R_2020, kCMFormatDescriptionYCbCrMatrix_SMPTE_240M_1995,
    };
    use objc2_core_video::{
        CVImageBuffer, CVPixelBuffer, CVPixelBufferGetPixelFormatType, kCVPixelBufferIOSurfacePropertiesKey,
        kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferPixelFormatTypeKey,
        kCVPixelFormatType_420YpCbCr8BiPlanarFullRange, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    };
    use objc2_video_toolbox::{
        VTDecodeFrameFlags, VTDecodeInfoFlags, VTDecompressionOutputCallbackRecord, VTDecompressionSession,
        VTSessionSetProperty, kVTDecompressionPropertyKey_RealTime, kVTInvalidSessionErr,
        kVTVideoDecoderMalfunctionErr, kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder,
    };

    use super::{
        AccessUnit, Codec, ColorInfo, EncodedFrame, FrameQueue, FrameSink, MAX_DIMENSION, Matrix, QUEUE_CAPACITY,
        Submit, VideoError, VideoEvent, VideoStats, split_access_unit,
    };
    use crate::stream::{host_seconds, instant_to_host};

    /// 解出的一幅画面：系统的像素缓冲区（NV12，可直接当 Metal 纹理），不拷贝
    pub struct Picture(CFRetained<CVPixelBuffer>);

    // SAFETY: CVPixelBuffer 的引用计数是原子的；解码完成后谁都不再写它，显示那头只读（交给 Metal 采样）
    unsafe impl Send for Picture {}
    // SAFETY: 同上，只读共享
    unsafe impl Sync for Picture {}

    impl Picture {
        pub fn buffer(&self) -> &CVPixelBuffer {
            &self.0
        }
    }

    /// 解出的一帧和它的来历
    pub struct DecodedFrame {
        pub picture: Picture,
        pub width: i32,
        pub height: i32,
        pub color: ColorInfo,
        pub number: u32,
        /// 收齐数据、解完的时刻（`host_seconds` 时基）
        pub received: f64,
        pub decoded: f64,
    }

    /// 同步解码器：一次进一帧、出一帧。不是线程安全的，由 [`VideoDecoder`] 的解码线程独占
    pub struct Decoder {
        codec: Option<Codec>,
        /// 最近收到的参数集。P 帧不带参数集，要用前面关键帧带来的
        vps: Vec<Vec<u8>>,
        sps: Vec<Vec<u8>>,
        pps: Vec<Vec<u8>>,
        params_changed: bool,
        session: Option<Session>,
        au: AccessUnit,
        /// 送进系统的帧编号，回调凭它认出是不是刚送进去的那一帧
        serial: usize,
    }

    impl Default for Decoder {
        fn default() -> Self {
            Self::new()
        }
    }

    impl Decoder {
        pub fn new() -> Self {
            Self {
                codec: None,
                vps: Vec::new(),
                sps: Vec::new(),
                pps: Vec::new(),
                params_changed: false,
                session: None,
                au: AccessUnit::default(),
                serial: 0,
            }
        }

        /// 测试用：模拟会话失效（睡眠唤醒）、看有没有会话
        #[cfg(test)]
        pub(crate) fn drop_session(&mut self) {
            self.session = None;
        }

        #[cfg(test)]
        pub(crate) fn has_session(&self) -> bool {
            self.session.is_some()
        }

        /// 丢掉参数集和会话，下一帧必须是带参数集的关键帧
        pub fn reset(&mut self) {
            self.vps.clear();
            self.sps.clear();
            self.pps.clear();
            self.params_changed = false;
            self.session = None;
        }

        /// 解一帧。出错时调用方应丢掉后面的非关键帧、请求关键帧
        pub fn decode(&mut self, frame: &EncodedFrame) -> Result<DecodedFrame, VideoError> {
            if self.codec != Some(frame.codec) {
                self.reset();
                self.codec = Some(frame.codec);
            }
            split_access_unit(frame.codec, &frame.data, &mut self.au)?;
            self.take_parameter_sets();
            let image = match self.decode_sample() {
                // 睡眠唤醒等情况下会话会失效：换新会话。关键帧不依赖之前的画面，可以马上重解
                Err(Failure::SessionLost(status)) if self.au.key => {
                    log::info!("串流的解码会话已失效（{status}），重建后重新解码关键帧");
                    self.session = None;
                    self.decode_sample().map_err(Failure::into_error)?
                }
                Err(Failure::SessionLost(status)) => {
                    self.session = None;
                    return Err(VideoError::Decoder(format!("解码会话已失效（{status}），将从下一个关键帧恢复")));
                }
                other => other.map_err(Failure::into_error)?,
            };
            let session = self.session.as_ref().ok_or_else(|| VideoError::Decoder("解码会话不存在".into()))?;
            let (width, height) = session.dimensions;
            Ok(DecodedFrame {
                picture: Picture(image),
                width,
                height,
                color: session.color,
                number: frame.number,
                received: instant_to_host(frame.received),
                decoded: host_seconds(),
            })
        }

        /// 新来的参数集存起来；只带一部分的沿用之前的其余部分
        fn take_parameter_sets(&mut self) {
            let au = &mut self.au;
            for (cached, fresh) in [(&mut self.vps, &mut au.vps), (&mut self.sps, &mut au.sps), (&mut self.pps, &mut au.pps)] {
                if !fresh.is_empty() && *cached != *fresh {
                    std::mem::swap(cached, fresh);
                    self.params_changed = true;
                }
            }
        }

        fn decode_sample(&mut self) -> Result<CFRetained<CVPixelBuffer>, Failure> {
            self.prepare_session()?;
            let session = self.session.as_ref().ok_or_else(|| Failure::Other(VideoError::Decoder("解码会话不存在".into())))?;
            let block = block_buffer(&self.au.sample)?;
            let sample = sample_buffer(&block, &session.format, self.au.sample.len())?;

            self.serial = self.serial.wrapping_add(1);
            let serial = self.serial;
            *session.lock_slot() = Slot { serial, ..Slot::default() };
            let mut info = VTDecodeInfoFlags::empty();
            // SAFETY: 会话和样本都有效；帧编号只当整数比较，不会被解引用。不设异步标志，系统在返回前调用回调
            let status = unsafe {
                session.session.decode_frame(&sample, VTDecodeFrameFlags::empty(), ptr::without_provenance_mut(serial), &mut info)
            };
            // 个别解码器即使不允许也可能异步，等它真的做完再看结果
            // SAFETY: 会话有效
            let wait = unsafe { session.session.wait_for_asynchronous_frames() };
            check_session(status, "VTDecompressionSessionDecodeFrame")?;
            check_session(wait, "VTDecompressionSessionWaitForAsynchronousFrames")?;
            let slot = std::mem::take(&mut *session.lock_slot());
            match slot.status {
                None => Err(Failure::Other(VideoError::Decoder("系统未输出图像".into()))),
                Some(status) if status != 0 => {
                    check_session(status, "解码输出回调")?;
                    Err(Failure::Other(VideoError::Decoder(format!("OSStatus {status}"))))
                }
                Some(_) if slot.dropped || info.contains(VTDecodeInfoFlags::FrameDropped) => {
                    Err(Failure::Other(VideoError::Decoder("系统丢弃了该帧".into())))
                }
                Some(_) => {
                    let image = slot.image.ok_or_else(|| Failure::Other(VideoError::Decoder("系统未输出图像".into())))?;
                    // 只认自己要的两种 NV12，别的格式显示那头画不了
                    let format = CVPixelBufferGetPixelFormatType(&image);
                    if format != kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
                        && format != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
                    {
                        return Err(Failure::Other(VideoError::Decoder(format!("输出格式不符合预期（{format:#x}）"))));
                    }
                    Ok(image)
                }
            }
        }

        /// 备好当前参数集对应的会话：参数集变了就换格式描述，尺寸、范围变了或系统不接受新格式时重建会话
        fn prepare_session(&mut self) -> Result<(), Failure> {
            let codec = self.codec.unwrap_or(Codec::H264);
            let missing = self.sps.is_empty() || self.pps.is_empty() || (codec == Codec::Hevc && self.vps.is_empty());
            if missing {
                return Err(Failure::Other(VideoError::Invalid("尚未收到参数集，请等待关键帧".into())));
            }
            if !self.params_changed && self.session.is_some() {
                return Ok(());
            }
            let format = match format_description(codec, &self.vps, &self.sps, &self.pps) {
                Ok(format) => format,
                Err(e) => {
                    // 坏参数集不留着，免得后面的 P 帧拿它解出花屏
                    self.reset();
                    return Err(Failure::Other(e));
                }
            };
            self.params_changed = false;
            // SAFETY: 格式描述有效
            let dimensions = unsafe { CMVideoFormatDescriptionGetDimensions(&format) };
            let (width, height) = (dimensions.width, dimensions.height);
            if !(1..=MAX_DIMENSION).contains(&width) || !(1..=MAX_DIMENSION).contains(&height) {
                self.reset();
                return Err(Failure::Other(VideoError::Invalid(format!("画面尺寸 {width}x{height} 超出范围"))));
            }
            let color = color_info(&format, height);
            let reusable = self.session.as_ref().is_some_and(|session| {
                session.color == color
                    && session.dimensions == (width, height)
                    // SAFETY: 会话和格式描述都有效
                    && unsafe { session.session.can_accept_format_description(&format) }
            });
            if let Some(session) = self.session.as_mut().filter(|_| reusable) {
                session.format = format;
            } else {
                // 先放掉旧会话再建新的，免得同时占两份硬件解码资源
                self.session = None;
                self.session = Some(Session::new(format, color, (width, height)).map_err(Failure::Other)?);
            }
            Ok(())
        }
    }

    /// 解码失败的两类：会话失效要重建，其余照常报错
    enum Failure {
        SessionLost(i32),
        Other(VideoError),
    }

    impl Failure {
        fn into_error(self) -> VideoError {
            match self {
                Self::SessionLost(status) => VideoError::Decoder(format!("解码会话已失效（{status}）")),
                Self::Other(e) => e,
            }
        }
    }

    fn check_session(status: i32, what: &str) -> Result<(), Failure> {
        match status {
            0 => Ok(()),
            _ if status == kVTInvalidSessionErr || status == kVTVideoDecoderMalfunctionErr => Err(Failure::SessionLost(status)),
            _ => Err(Failure::Other(VideoError::Decoder(format!("{what} 返回 {status}")))),
        }
    }

    /// 回调写、解码线程读的一格
    #[derive(Default)]
    struct Slot {
        serial: usize,
        status: Option<i32>,
        dropped: bool,
        image: Option<CFRetained<CVImageBuffer>>,
    }

    struct Session {
        session: CFRetained<VTDecompressionSession>,
        format: CFRetained<CMFormatDescription>,
        color: ColorInfo,
        dimensions: (i32, i32),
        /// 回调的落脚处。放在堆上地址不变，会话作废后才释放（见 Drop）
        slot: Box<Mutex<Slot>>,
    }

    // SAFETY: 里面只有 CF 对象（引用计数是原子的）和自己的 Mutex。会话不绑定线程，解码器只经 &mut self 使用，
    // 同一时刻只有一个线程调用会话；回调线程只碰 Mutex 里的 Slot
    unsafe impl Send for Session {}

    impl Session {
        fn new(format: CFRetained<CMFormatDescription>, color: ColorInfo, dimensions: (i32, i32)) -> Result<Self, VideoError> {
            let slot = Box::new(Mutex::new(Slot::default()));
            let callback = VTDecompressionOutputCallbackRecord {
                decompressionOutputCallback: Some(on_output),
                decompressionOutputRefCon: ptr::from_ref::<Mutex<Slot>>(&*slot).cast_mut().cast(),
            };
            // 优先硬件解码；用 Enable 而不是 Require，没有硬件时系统自动退回软件解码
            // SAFETY: 系统提供的常量字符串
            let hardware_key = unsafe { kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder };
            let specification = CFDictionary::<CFString, CFBoolean>::from_slices(&[hardware_key], &[CFBoolean::new(true)]);

            // 输出 NV12，范围跟着码流声明的走（420f 或 420v），系统就不缩放电平；
            // 要能直接当 Metal 纹理用（IOSurface 支持的缓冲区），显示时零拷贝
            let pixel_format = if color.full_range {
                kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
            } else {
                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            };
            let pixel_format = CFNumber::new_i32(i32::from_ne_bytes(pixel_format.to_ne_bytes()));
            let surface = CFDictionary::<CFString, CFType>::from_slices(&[], &[]);
            // SAFETY: 系统提供的常量字符串
            let keys = unsafe { [kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferIOSurfacePropertiesKey] };
            let values: [&CFType; 3] = [&pixel_format, CFBoolean::new(true), &surface];
            let attributes = CFDictionary::<CFString, CFType>::from_slices(&keys, &values);

            let mut raw: *mut VTDecompressionSession = ptr::null_mut();
            // SAFETY: 参数都是有效的 CF 对象；callback 只在调用期间读取；raw 指向本地变量
            let status = unsafe {
                VTDecompressionSession::create(
                    None,
                    &format,
                    Some(specification.as_opaque()),
                    Some(attributes.as_opaque()),
                    &callback,
                    NonNull::from(&mut raw),
                )
            };
            let session = NonNull::new(raw)
                .filter(|_| status == 0)
                .ok_or_else(|| VideoError::Decoder(format!("无法创建解码会话：OSStatus {status}")))?;
            // SAFETY: Create 成功时交出一个 +1 的引用，由 CFRetained 接管
            let session = unsafe { CFRetained::from_raw(session) };
            // 串流要的是低延迟：告诉系统这是实时播放。只是提示，设置失败照样能解
            let yes: &CFType = CFBoolean::new(true);
            // SAFETY: 会话和常量都有效
            let status = unsafe { VTSessionSetProperty(&session, kVTDecompressionPropertyKey_RealTime, Some(yes)) };
            if status != 0 {
                log::debug!("解码会话不接受实时设置：OSStatus {status}");
            }
            Ok(Self { session, format, color, dimensions, slot })
        }

        fn lock_slot(&self) -> MutexGuard<'_, Slot> {
            self.slot.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            // 作废之后系统不再调用回调，Slot 才能放心释放
            // SAFETY: 会话有效
            unsafe {
                self.session.wait_for_asynchronous_frames();
                self.session.invalidate();
            }
        }
    }

    /// 系统每解出一帧调用一次，可能在它自己的线程上
    unsafe extern "C-unwind" fn on_output(
        output_ref: *mut c_void,
        frame_ref: *mut c_void,
        status: i32,
        flags: VTDecodeInfoFlags,
        image: *mut CVImageBuffer,
        _presentation_time: CMTime,
        _duration: CMTime,
    ) {
        // SAFETY: output_ref 是 Session::slot 的地址，会话作废前一直有效
        let Some(slot) = (unsafe { output_ref.cast::<Mutex<Slot>>().as_ref() }) else {
            return;
        };
        let mut slot = slot.lock().unwrap_or_else(PoisonError::into_inner);
        if frame_ref.addr() != slot.serial {
            return;
        }
        slot.status = Some(status);
        slot.dropped = flags.intersects(VTDecodeInfoFlags::FrameDropped | VTDecodeInfoFlags::FrameInterrupted);
        // SAFETY: 回调期间 image 有效；retain 一次，留到解码线程取走
        slot.image = NonNull::new(image).map(|image| unsafe { CFRetained::retain(image) });
    }

    /// 按参数集建格式描述（交给系统解析、校验参数集）
    fn format_description(
        codec: Codec,
        vps: &[Vec<u8>],
        sps: &[Vec<u8>],
        pps: &[Vec<u8>],
    ) -> Result<CFRetained<CMFormatDescription>, VideoError> {
        let sets: Vec<&[u8]> = match codec {
            Codec::H264 => sps.iter().chain(pps).map(Vec::as_slice).collect(),
            Codec::Hevc => vps.iter().chain(sps).chain(pps).map(Vec::as_slice).collect(),
        };
        if sets.iter().any(|unit| unit.is_empty()) {
            return Err(VideoError::Invalid("参数集为空".into()));
        }
        let pointers: Vec<NonNull<u8>> = sets.iter().map(|unit| NonNull::from(*unit).cast()).collect();
        let sizes: Vec<usize> = sets.iter().map(|unit| unit.len()).collect();
        let mut raw: *const CMFormatDescription = ptr::null();
        // SAFETY: pointers、sizes 一一对应，指向的切片在调用期间有效；4 是样本里长度前缀的字节数
        let status = unsafe {
            match codec {
                Codec::H264 => CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    None,
                    sets.len(),
                    NonNull::from(pointers.as_slice()).cast(),
                    NonNull::from(sizes.as_slice()).cast(),
                    4,
                    NonNull::from(&mut raw),
                ),
                Codec::Hevc => CMVideoFormatDescriptionCreateFromHEVCParameterSets(
                    None,
                    sets.len(),
                    NonNull::from(pointers.as_slice()).cast(),
                    NonNull::from(sizes.as_slice()).cast(),
                    4,
                    None,
                    NonNull::from(&mut raw),
                ),
            }
        };
        let format = NonNull::new(raw.cast_mut())
            .filter(|_| status == 0)
            .ok_or_else(|| VideoError::Invalid(format!("参数集无效（OSStatus {status}）")))?;
        // SAFETY: Create 成功时交出一个 +1 的引用
        Ok(unsafe { CFRetained::from_raw(format) })
    }

    /// 码流 VUI 里写的颜色系数和范围。没写范围就是有限范围（规范的默认值），没写系数按高度猜
    fn color_info(format: &CMFormatDescription, height: i32) -> ColorInfo {
        // SAFETY: 格式描述和常量键都有效
        let full_range = unsafe { format.extension(kCMFormatDescriptionExtension_FullRangeVideo) }
            .as_deref()
            .and_then(CFType::downcast_ref::<CFBoolean>)
            .is_some_and(CFBoolean::as_bool);
        // SAFETY: 同上
        let matrix = unsafe { format.extension(kCMFormatDescriptionExtension_YCbCrMatrix) };
        let Some(matrix) = matrix.as_deref().and_then(CFType::downcast_ref::<CFString>) else {
            return ColorInfo::guess(height, full_range);
        };
        // SAFETY: 系统提供的常量字符串
        let matrix = unsafe {
            if matrix == kCMFormatDescriptionYCbCrMatrix_ITU_R_601_4 || matrix == kCMFormatDescriptionYCbCrMatrix_SMPTE_240M_1995 {
                // SMPTE 240M 和 601 的系数只差千分之几，不单独处理
                Matrix::Bt601
            } else if matrix == kCMFormatDescriptionYCbCrMatrix_ITU_R_2020 {
                Matrix::Bt2020
            } else {
                Matrix::Bt709
            }
        };
        ColorInfo { matrix, full_range }
    }

    /// 把样本拷进 CoreMedia 自己分配的内存。系统可能在返回后还拿着它，不能借用我们的缓冲区
    fn block_buffer(sample: &[u8]) -> Result<CFRetained<CMBlockBuffer>, Failure> {
        let fail = |status| Failure::Other(VideoError::Decoder(format!("无法创建数据块（OSStatus {status}）")));
        let mut raw: *mut CMBlockBuffer = ptr::null_mut();
        // SAFETY: 内存块为空、分配器为默认，由 CoreMedia 分配 sample.len() 字节；raw 指向本地变量
        let status = unsafe {
            CMBlockBuffer::create_with_memory_block(
                None,
                ptr::null_mut(),
                sample.len(),
                None,
                ptr::null(),
                0,
                sample.len(),
                kCMBlockBufferAssureMemoryNowFlag,
                NonNull::from(&mut raw),
            )
        };
        let block = NonNull::new(raw).filter(|_| status == 0).ok_or_else(|| fail(status))?;
        // SAFETY: Create 成功时交出一个 +1 的引用
        let block = unsafe { CFRetained::from_raw(block) };
        // SAFETY: 源切片有效，长度与数据块一致
        let status = unsafe { CMBlockBuffer::replace_data_bytes(NonNull::from(sample).cast::<c_void>(), &block, 0, sample.len()) };
        if status != 0 {
            return Err(fail(status));
        }
        Ok(block)
    }

    fn sample_buffer(block: &CMBlockBuffer, format: &CMFormatDescription, size: usize) -> Result<CFRetained<CMSampleBuffer>, Failure> {
        let mut raw: *mut CMSampleBuffer = ptr::null_mut();
        // SAFETY: 数据块和格式描述有效；一个样本、不带时间，大小数组指向本地变量
        let status = unsafe {
            CMSampleBuffer::create_ready(None, Some(block), Some(format), 1, 0, ptr::null(), 1, &size, NonNull::from(&mut raw))
        };
        let sample = NonNull::new(raw)
            .filter(|_| status == 0)
            .ok_or_else(|| Failure::Other(VideoError::Decoder(format!("无法创建样本（OSStatus {status}）"))))?;
        // SAFETY: Create 成功时交出一个 +1 的引用
        Ok(unsafe { CFRetained::from_raw(sample) })
    }

    // ------------------------------------------------------------ 解码线程

    struct Shared {
        queue: Mutex<FrameQueue>,
        wake: Condvar,
        stop: AtomicBool,
        decoded: std::sync::atomic::AtomicU64,
        errors: std::sync::atomic::AtomicU64,
    }

    impl Shared {
        fn queue(&self) -> MutexGuard<'_, FrameQueue> {
            self.queue.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    /// 带解码线程的解码器：`submit` 不等解码，解出的画面交给 `sink`，要关键帧、尺寸变了经 `events` 通知。
    /// 丢掉（drop）时停下线程
    pub struct VideoDecoder {
        shared: Arc<Shared>,
        thread: Option<JoinHandle<()>>,
    }

    impl VideoDecoder {
        pub fn start(sink: Arc<dyn FrameSink>, events: Box<dyn Fn(VideoEvent) + Send + Sync>) -> Result<Self, VideoError> {
            let shared = Arc::new(Shared {
                queue: Mutex::new(FrameQueue::new(QUEUE_CAPACITY)),
                wake: Condvar::new(),
                stop: AtomicBool::new(false),
                decoded: Default::default(),
                errors: Default::default(),
            });
            let worker = shared.clone();
            let thread = std::thread::Builder::new()
                .name("stream-video".into())
                .spawn(move || run(&worker, &*sink, &*events))
                .map_err(|e| VideoError::Decoder(format!("无法启动解码线程：{e}")))?;
            Ok(Self { shared, thread: Some(thread) })
        }

        /// 交一帧去解。立刻返回；`NeedKeyframe` 时调用方应请求关键帧
        pub fn submit(&self, frame: EncodedFrame) -> Submit {
            let result = self.shared.queue().push(frame);
            self.shared.wake.notify_one();
            result
        }

        pub fn stats(&self) -> VideoStats {
            let mut stats = self.shared.queue().stats;
            stats.decoded = self.shared.decoded.load(Ordering::Relaxed);
            stats.errors = self.shared.errors.load(Ordering::Relaxed);
            stats
        }
    }

    impl Drop for VideoDecoder {
        fn drop(&mut self) {
            self.shared.stop.store(true, Ordering::Relaxed);
            self.shared.wake.notify_all();
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn run(shared: &Shared, sink: &dyn FrameSink, events: &dyn Fn(VideoEvent)) {
        // 解码在关键路径上：和系统的界面线程同一优先级
        // SAFETY: 只改当前线程的 QoS
        unsafe { libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0) };
        let mut decoder = Decoder::new();
        let mut size = None;
        loop {
            let frame = {
                let mut queue = shared.queue();
                loop {
                    if shared.stop.load(Ordering::Relaxed) {
                        return;
                    }
                    if let Some(frame) = queue.pop() {
                        break frame;
                    }
                    queue = shared.wake.wait(queue).unwrap_or_else(PoisonError::into_inner);
                }
            };
            match decoder.decode(&frame) {
                Ok(picture) => {
                    shared.decoded.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if size != Some((picture.width, picture.height)) {
                        size = Some((picture.width, picture.height));
                        events(VideoEvent::Resized { width: picture.width, height: picture.height });
                    }
                    sink.frame(picture);
                }
                Err(e) => {
                    // 码流内容不进日志，只记原因
                    log::debug!("串流画面第 {} 帧解码失败：{e}", frame.number);
                    shared.errors.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    shared.queue().reset_to_keyframe();
                    events(VideoEvent::NeedKeyframe);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(codec: Codec, data: &[u8]) -> EncodedFrame {
        EncodedFrame { codec, data: data.to_vec(), keyframe: false, number: 0, received: Instant::now() }
    }

    const IDR_264: &[u8] = &[0, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88, 0x80];
    const P_264: &[u8] = &[0, 0, 0, 1, 0x41, 0x9a, 0x02];

    #[test]
    fn splits_annex_b() {
        let data = [0xff, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 4, 0, 0];
        let units: Vec<&[u8]> = nal_units(&data).collect();
        assert_eq!(units, vec![&[0x67, 1, 2][..], &[0x68, 3][..], &[0x65, 4][..]]);
        assert_eq!(nal_units(&[]).count(), 0);
        assert_eq!(nal_units(&[0, 0, 1]).count(), 0);
        assert_eq!(nal_units(&[1, 2, 3]).count(), 0);
        assert_eq!(nal_units(&[0, 0, 1, 0, 0, 1, 0, 0, 1]).count(), 0);
    }

    #[test]
    fn classifies_units() {
        assert_eq!(nal_kind(Codec::H264, &[0x67]), NalKind::Sps);
        assert_eq!(nal_kind(Codec::H264, &[0x68]), NalKind::Pps);
        assert_eq!(nal_kind(Codec::H264, &[0x65]), NalKind::Slice { key: true });
        assert_eq!(nal_kind(Codec::H264, &[0x41]), NalKind::Slice { key: false });
        assert_eq!(nal_kind(Codec::H264, &[0x09]), NalKind::Other);
        assert_eq!(nal_kind(Codec::H264, &[0xe5]), NalKind::Other);
        // HEVC：类型在 (头 >> 1) & 0x3f
        assert_eq!(nal_kind(Codec::Hevc, &[0x40, 0x01]), NalKind::Vps);
        assert_eq!(nal_kind(Codec::Hevc, &[0x42, 0x01]), NalKind::Sps);
        assert_eq!(nal_kind(Codec::Hevc, &[0x44, 0x01]), NalKind::Pps);
        assert_eq!(nal_kind(Codec::Hevc, &[0x26, 0x01]), NalKind::Slice { key: true }); // IDR_W_RADL
        assert_eq!(nal_kind(Codec::Hevc, &[0x2a, 0x01]), NalKind::Slice { key: true }); // CRA
        assert_eq!(nal_kind(Codec::Hevc, &[0x02, 0x01]), NalKind::Slice { key: false }); // TRAIL_R
        assert_eq!(nal_kind(Codec::Hevc, &[0x4e, 0x01]), NalKind::Other); // SEI
        assert_eq!(nal_kind(Codec::Hevc, &[0x26]), NalKind::Other); // 头不完整
    }

    #[test]
    fn split_checks_limits() {
        let mut au = AccessUnit::default();
        split_access_unit(Codec::H264, IDR_264, &mut au).unwrap();
        assert!(au.key);
        assert_eq!((au.sps.len(), au.pps.len()), (1, 1));
        assert_eq!(au.sample, [0, 0, 0, 3, 0x65, 0x88, 0x80]);
        // 只有参数集、没有图像
        assert!(split_access_unit(Codec::H264, &[0, 0, 1, 0x67, 1], &mut au).is_err());
        // 参数集太多
        let many: Vec<u8> = (0..=MAX_PARAMETER_SETS).flat_map(|_| [0, 0, 1, 0x67, 1]).chain([0, 0, 1, 0x65, 1]).collect();
        assert!(split_access_unit(Codec::H264, &many, &mut au).is_err());
        // 太大
        let mut huge = vec![0u8; MAX_FRAME_BYTES + 1];
        huge[..5].copy_from_slice(&[0, 0, 1, 0x65, 1]);
        assert!(split_access_unit(Codec::H264, &huge, &mut au).is_err());
    }

    #[test]
    fn queue_waits_for_keyframe_and_drops_on_overflow() {
        let mut q = FrameQueue::new(3);
        // 开头要先等关键帧
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::NeedKeyframe);
        // 协议层标成关键帧、NAL 却不是的，不算
        let mut fake = frame(Codec::H264, P_264);
        fake.keyframe = true;
        assert_eq!(q.push(fake), Submit::NeedKeyframe);
        assert_eq!(q.push(frame(Codec::H264, IDR_264)), Submit::Queued);
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::Queued);
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::Queued);
        assert_eq!(q.len(), 3);
        // 满了：整队丢掉，这一帧不是关键帧也丢，之后等关键帧
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::NeedKeyframe);
        assert!(q.is_empty());
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::NeedKeyframe);
        assert_eq!(q.push(frame(Codec::H264, IDR_264)), Submit::Queued);
        // 满了但来的是关键帧：旧的丢掉，从它开始
        q.push(frame(Codec::H264, P_264));
        q.push(frame(Codec::H264, P_264));
        assert_eq!(q.push(frame(Codec::H264, IDR_264)), Submit::Queued);
        assert_eq!(q.len(), 1);
        assert!(is_keyframe(&q.pop().unwrap()));
        // 解码出错后也要等关键帧
        q.push(frame(Codec::H264, P_264));
        q.reset_to_keyframe();
        assert!(q.is_empty());
        assert_eq!(q.push(frame(Codec::H264, P_264)), Submit::NeedKeyframe);
        assert_eq!(q.stats.received, 13);
        assert_eq!(q.stats.dropped, 12);
    }

    /// 8 位采样值换成 RGB（0～255）
    fn to_rgb(info: ColorInfo, y: u8, cb: u8, cr: u8) -> [f64; 3] {
        let m = info.rgb_transform();
        let v = [f64::from(y) / 255.0, f64::from(cb) / 255.0, f64::from(cr) / 255.0];
        m.map(|row| {
            let x = f64::from(row[0]) * v[0] + f64::from(row[1]) * v[1] + f64::from(row[2]) * v[2] + f64::from(row[3]);
            (x.clamp(0.0, 1.0) * 255.0 * 100.0).round() / 100.0
        })
    }

    fn assert_rgb(actual: [f64; 3], expected: [f64; 3], what: &str) {
        assert!(
            actual.iter().zip(expected).all(|(a, e)| (a - e).abs() <= 2.5),
            "{what}: 得到 {actual:?}，应为 {expected:?}"
        );
    }

    #[test]
    fn color_matrices() {
        let lim709 = ColorInfo { matrix: Matrix::Bt709, full_range: false };
        let full601 = ColorInfo { matrix: Matrix::Bt601, full_range: true };
        let lim601 = ColorInfo { matrix: Matrix::Bt601, full_range: false };
        let lim2020 = ColorInfo { matrix: Matrix::Bt2020, full_range: false };
        // 有限范围：16 是黑、235 是白
        assert_rgb(to_rgb(lim709, 16, 128, 128), [0.0; 3], "709 有限范围的黑");
        assert_rgb(to_rgb(lim709, 235, 128, 128), [255.0; 3], "709 有限范围的白");
        assert_rgb(to_rgb(lim709, 126, 128, 128), [128.0; 3], "709 有限范围的中灰");
        // 全范围：0 是黑、255 是白
        assert_rgb(to_rgb(full601, 0, 128, 128), [0.0; 3], "601 全范围的黑");
        assert_rgb(to_rgb(full601, 255, 128, 128), [255.0; 3], "601 全范围的白");
        // 纯红在各标准下的 YCbCr（ITU 文档的换算值）
        assert_rgb(to_rgb(lim709, 63, 102, 240), [255.0, 0.0, 0.0], "709 的红");
        assert_rgb(to_rgb(lim601, 81, 90, 240), [255.0, 0.0, 0.0], "601 的红");
        assert_rgb(to_rgb(full601, 76, 85, 255), [255.0, 0.0, 0.0], "601 全范围的红");
        assert_rgb(to_rgb(lim2020, 74, 97, 240), [255.0, 0.0, 0.0], "2020 的红");
        // 709 的绿、蓝
        assert_rgb(to_rgb(lim709, 173, 42, 26), [0.0, 255.0, 0.0], "709 的绿");
        assert_rgb(to_rgb(lim709, 32, 240, 118), [0.0, 0.0, 255.0], "709 的蓝");
        // 用错系数时颜色明显不对：601 的红按 709 解，红色分量还在，绿色却偏出去了
        let wrong = to_rgb(lim709, 81, 90, 240);
        assert!(wrong[1] > 10.0 || wrong[2] > 10.0, "{wrong:?}");
        assert_eq!(ColorInfo::guess(1440, false).matrix, Matrix::Bt709);
        assert_eq!(ColorInfo::guess(480, true).matrix, Matrix::Bt601);
    }

    /// 用 VideoToolbox 真解码的测试（只在 Mac 上）。码流是 ffmpeg 编的 320×192 纯色画面，第 i 帧在 x = 16+48i、
    /// y = 64 处有一个 32×32 的白块，用来认帧序。生成办法（2026-12-18，ffmpeg 8 带 libx264、libx265）：
    /// 画面源 `color=c=0x3060A0:s=320x192:r=30` 加四个 `drawbox=x=16+48i:y=64:w=32:h=32:color=white:t=fill:enable='eq(n,i)'`，
    /// 取 4 帧、`bframes=0`；H.264 用 `-bsf:v filter_units=remove_types=6` 去掉带编码器参数的 SEI，HEVC 用 x265 的 `info=0`；
    /// 颜色标记分别是 `-colorspace smpte170m -color_range pc`（h264_601full）和 `-colorspace bt709 -color_range tv`（其余）。
    /// hevcsmall 是同一底色的 176×144 两帧
    #[cfg(target_os = "macos")]
    mod decode {
        use std::sync::{Arc, Mutex};

        use objc2_core_video::{
            CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferLockBaseAddress,
            CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
        };

        use super::super::*;

        const H264_601_FULL: &[u8] = include_bytes!("testdata/h264_601full.h264");
        const H264_709: &[u8] = include_bytes!("testdata/h264_709.h264");
        const HEVC_709: &[u8] = include_bytes!("testdata/hevc709.hevc");
        /// 176×144，两帧：测中途换分辨率
        const HEVC_SMALL: &[u8] = include_bytes!("testdata/hevcsmall.hevc");
        /// 远程桌面测试用的 8208×32 一帧（超过 8192 的上限），借用它的测试数据
        const H264_WIDE: &[u8] = include_bytes!("../h264_testdata/wide.h264");

        /// 按图像分片切成一帧一段：每个图像分片开始一帧，前面紧挨着的参数集、SEI 归这一帧
        fn access_units(codec: Codec, stream: &[u8]) -> Vec<Vec<u8>> {
            let mut frames = Vec::new();
            let mut current = Vec::new();
            for unit in nal_units(stream) {
                let slice = matches!(nal_kind(codec, unit), NalKind::Slice { .. });
                current.extend_from_slice(&[0, 0, 0, 1]);
                current.extend_from_slice(unit);
                if slice {
                    frames.push(std::mem::take(&mut current));
                }
            }
            frames
        }

        fn encoded(codec: Codec, data: Vec<u8>, number: u32) -> EncodedFrame {
            EncodedFrame { codec, data, keyframe: number == 0, number, received: Instant::now() }
        }

        /// 亮度平面上 (x, y) 处的采样值
        fn luma(frame: &DecodedFrame, x: usize, y: usize) -> u8 {
            let buffer = frame.picture.buffer();
            // SAFETY: 缓冲区有效；只读锁，读完解锁；坐标在 320×192 以内
            unsafe {
                assert_eq!(CVPixelBufferLockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly), 0);
                let base = CVPixelBufferGetBaseAddressOfPlane(buffer, 0).cast::<u8>();
                let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0);
                let value = *base.add(y * stride + x);
                CVPixelBufferUnlockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly);
                value
            }
        }

        /// 底色的亮度约 86，白块约 255（ffmpeg 画框时按 8 位满值写，不管范围标记）
        fn check_order(frame: &DecodedFrame, index: usize) {
            for slot in 0..4 {
                let value = luma(frame, 16 + 48 * slot + 16, 80);
                if slot == index {
                    assert!(value > 230, "第 {index} 帧的白块：{value}");
                } else {
                    assert!(value < 150, "第 {index} 帧位置 {slot} 不该有白块：{value}");
                }
            }
        }

        fn decode_all(decoder: &mut Decoder, codec: Codec, stream: &[u8]) -> Vec<DecodedFrame> {
            access_units(codec, stream)
                .into_iter()
                .enumerate()
                .map(|(i, data)| decoder.decode(&encoded(codec, data, i as u32)).unwrap())
                .collect()
        }

        #[test]
        fn decodes_h264_and_reads_color_info() {
            let mut decoder = Decoder::new();
            let frames = decode_all(&mut decoder, Codec::H264, H264_601_FULL);
            assert_eq!(frames.len(), 4);
            for (i, frame) in frames.iter().enumerate() {
                assert_eq!((frame.width, frame.height, frame.number), (320, 192, i as u32));
                assert_eq!(frame.color, ColorInfo { matrix: Matrix::Bt601, full_range: true });
                assert!(frame.decoded >= frame.received);
                check_order(frame, i);
            }
            let frames = decode_all(&mut Decoder::new(), Codec::H264, H264_709);
            assert_eq!(frames[0].color, ColorInfo { matrix: Matrix::Bt709, full_range: false });
            check_order(&frames[3], 3);
        }

        #[test]
        fn decodes_hevc_and_follows_resolution_and_codec_changes() {
            let mut decoder = Decoder::new();
            let frames = decode_all(&mut decoder, Codec::Hevc, HEVC_709);
            assert_eq!(frames.len(), 4);
            for (i, frame) in frames.iter().enumerate() {
                assert_eq!((frame.width, frame.height), (320, 192));
                assert_eq!(frame.color, ColorInfo { matrix: Matrix::Bt709, full_range: false });
                check_order(frame, i);
            }
            let small = decode_all(&mut decoder, Codec::Hevc, HEVC_SMALL);
            assert_eq!((small[1].width, small[1].height), (176, 144));
            // 同一个解码器换成 H.264 也行
            let frames = decode_all(&mut decoder, Codec::H264, H264_709);
            assert_eq!((frames[0].width, frames[0].height), (320, 192));
        }

        #[test]
        fn rejects_bad_input_and_recovers_at_keyframe() {
            let units = access_units(Codec::H264, H264_709);
            let mut decoder = Decoder::new();
            // 还没有参数集的 P 帧
            assert!(decoder.decode(&encoded(Codec::H264, units[1].clone(), 1)).is_err());
            let cases: Vec<Vec<u8>> = vec![
                Vec::new(),
                vec![0, 0, 1],
                vec![0, 0, 0, 1, 0x65],
                vec![0, 0, 0, 1, 0x67, 0, 0, 1, 0x68, 0, 0, 1, 0x65, 0x88],
                vec![0xff; 64],
                (0..=255u8).cycle().take(4096).collect(),
            ];
            for case in cases {
                assert!(decoder.decode(&encoded(Codec::H264, case.clone(), 9)).is_err(), "{case:?}");
                assert!(decoder.decode(&encoded(Codec::Hevc, case, 9)).is_err());
            }
            // 截断、逐字节翻转的关键帧：不能崩，之后完整的关键帧照样能解
            for codec in [Codec::H264, Codec::Hevc] {
                let stream = if codec == Codec::H264 { H264_709 } else { HEVC_709 };
                let idr = access_units(codec, stream).remove(0);
                for len in (0..idr.len()).step_by(5) {
                    let _ = decoder.decode(&encoded(codec, idr[..len].to_vec(), 0));
                }
                for at in 0..idr.len() {
                    let mut bad = idr.clone();
                    bad[at] ^= 0x5a;
                    let _ = decoder.decode(&encoded(codec, bad, 0));
                }
                decoder.reset();
                let frame = decoder.decode(&encoded(codec, idr, 0)).unwrap();
                check_order(&frame, 0);
            }
            // 会话丢了（如睡眠唤醒）也能从关键帧恢复
            decoder.drop_session();
            assert!(decoder.decode(&encoded(Codec::H264, units[0].clone(), 0)).is_ok());
        }

        #[test]
        fn rejects_oversized_pictures() {
            let mut decoder = Decoder::new();
            let frame = access_units(Codec::H264, H264_WIDE).remove(0);
            assert!(matches!(decoder.decode(&encoded(Codec::H264, frame, 0)), Err(VideoError::Invalid(_))));
            assert!(!decoder.has_session());
        }

        #[derive(Default)]
        struct Collect(Mutex<Vec<(u32, i32)>>);

        impl FrameSink for Collect {
            fn frame(&self, frame: DecodedFrame) {
                self.0.lock().unwrap().push((frame.number, frame.width));
            }
        }

        #[test]
        fn decoder_thread_delivers_frames_and_asks_for_keyframes() {
            let sink = Arc::new(Collect::default());
            let events = Arc::new(Mutex::new(Vec::new()));
            let log = events.clone();
            let decoder = VideoDecoder::start(sink.clone(), Box::new(move |e| log.lock().unwrap().push(e))).unwrap();
            let units = access_units(Codec::Hevc, HEVC_709);
            // 先来 P 帧：不收，要关键帧
            assert_eq!(decoder.submit(encoded(Codec::Hevc, units[1].clone(), 1)), Submit::NeedKeyframe);
            for (i, unit) in units.iter().enumerate() {
                assert_eq!(decoder.submit(encoded(Codec::Hevc, unit.clone(), i as u32)), Submit::Queued);
            }
            // 解不出来的坏帧：解码线程报「要关键帧」，之后的 P 帧不收
            let mut broken = units[1].clone();
            let len = broken.len();
            broken[len / 2..].fill(0xa5);
            broken.truncate(len - 3);
            decoder.submit(encoded(Codec::Hevc, vec![0, 0, 0, 1, 0x02, 0x01, 0xff], 7));
            let deadline = Instant::now() + std::time::Duration::from_secs(5);
            while !events.lock().unwrap().contains(&VideoEvent::NeedKeyframe) && Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            assert_eq!(sink.0.lock().unwrap().iter().map(|f| f.0).collect::<Vec<_>>(), [0, 1, 2, 3]);
            assert_eq!(events.lock().unwrap()[0], VideoEvent::Resized { width: 320, height: 192 });
            assert!(events.lock().unwrap().contains(&VideoEvent::NeedKeyframe));
            assert_eq!(decoder.submit(encoded(Codec::Hevc, units[2].clone(), 8)), Submit::NeedKeyframe);
            let stats = decoder.stats();
            assert_eq!((stats.decoded, stats.errors), (4, 1));
            drop(decoder);
        }
    }
}
