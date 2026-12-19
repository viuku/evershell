//! 远程桌面图形通道（MS-RDPEGFX）的 H.264 解码，用 macOS 自带的 VideoToolbox。
//!
//! 不打包 OpenH264 这类 C 解码器：H.264 有专利，系统解码器由 Apple 授权，还能用上硬件解码。
//! ironrdp-egfx 每个画面（surface）一个解码器，按 `H264Decoder` 接口调用；颜色转换由它按
//! MS-RDPEGFX 规定的全范围 BT.709 自己做，所以这里只交出原样的 Y、U、V 采样值。
//!
//! 码流来自服务器，按不可信输入处理：不 panic、不越界、画面尺寸有上限，系统调用的结果都检查。

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::{Mutex, PoisonError};

use ironrdp_egfx::decode::{DecodedFrame, DecoderError, DecoderResult, H264Decoder, Yuv420Frame};
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_media::{
    CMBlockBuffer, CMFormatDescription, CMSampleBuffer, CMTime,
    CMVideoFormatDescriptionCreateFromH264ParameterSets, CMVideoFormatDescriptionGetDimensions,
    kCMBlockBufferAssureMemoryNowFlag, kCMFormatDescriptionExtension_FullRangeVideo,
};
use objc2_core_video::{
    CVImageBuffer, CVPixelBuffer, CVPixelBufferGetBaseAddressOfPlane,
    CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeight, CVPixelBufferGetHeightOfPlane,
    CVPixelBufferGetPixelFormatType, CVPixelBufferGetPlaneCount, CVPixelBufferGetWidth,
    CVPixelBufferGetWidthOfPlane, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags,
    CVPixelBufferUnlockBaseAddress, kCVPixelBufferPixelFormatTypeKey,
    kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, kCVReturnSuccess,
};
use objc2_video_toolbox::{
    VTDecodeFrameFlags, VTDecodeInfoFlags, VTDecompressionOutputCallbackRecord,
    VTDecompressionSession, VTSessionSetProperty, kVTDecompressionPropertyKey_RealTime,
    kVTInvalidSessionErr, kVTVideoDecoderMalfunctionErr,
    kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder,
};

/// 画面宽高上限。Windows 的单个画面最大 8192，再大只可能是恶意码流想让解码器分配巨量内存
const MAX_DIMENSION: u16 = 8192;
/// 一帧里最多收多少个 SPS、PPS。正常码流各一个，上限只防止恶意码流塞进成千上万个
const MAX_PARAMETER_SETS: usize = 32;

/// 新建解码器；本机的 VideoToolbox 不支持 H.264 时返回 None（实际上 macOS 都支持）
pub fn decoder() -> Option<Box<dyn H264Decoder>> {
    Some(Box::new(VideoToolboxDecoder::new()))
}

/// 基于 VideoToolbox 的 H.264 解码器，同步解码，一次进一帧、出一帧
pub struct VideoToolboxDecoder {
    /// 最近收到的参数集。P 帧不带参数集，要用前面关键帧带来的
    sps: Vec<Vec<u8>>,
    pps: Vec<Vec<u8>>,
    /// 参数集变了、还没按新的建格式描述
    params_changed: bool,
    session: Option<Session>,
    /// 送进 VideoToolbox 的样本：每个分片前加 4 字节长度。复用，免得每帧分配
    sample: Vec<u8>,
    /// 拆开交错的 CbCr 用的 U、V 平面，复用
    u: Vec<u8>,
    v: Vec<u8>,
    /// 每帧的编号，回调凭它认出是不是刚送进去的那一帧
    frame_number: usize,
}

impl VideoToolboxDecoder {
    pub fn new() -> Self {
        Self {
            sps: Vec::new(),
            pps: Vec::new(),
            params_changed: false,
            session: None,
            sample: Vec::new(),
            u: Vec::new(),
            v: Vec::new(),
            frame_number: 0,
        }
    }

    /// 解一帧，结果写进 `out`
    fn decode_access_unit(&mut self, data: &[u8], out: &mut Yuv420Frame) -> DecoderResult<()> {
        let is_idr = self.split_access_unit(data)?;
        if self.sample.is_empty() {
            return Err(DecoderError::msg("无法解码 H.264：数据中没有图像分片"));
        }
        let image = match self.decode_sample() {
            // 睡眠唤醒等情况下会话会失效：换一个新会话。关键帧不依赖之前的画面，可以马上重解
            Err(Failure::SessionLost(status)) if is_idr => {
                log::info!("VideoToolbox 会话已失效（{status}），重建后重新解码关键帧");
                self.session = None;
                self.decode_sample().map_err(Failure::into_error)?
            }
            Err(Failure::SessionLost(status)) => {
                self.session = None;
                return Err(DecoderError::msg(format!(
                    "H.264 解码失败：VideoToolbox 会话已失效（{status}），将从下一个关键帧恢复"
                )));
            }
            other => other.map_err(Failure::into_error)?,
        };
        copy_planes(&image, out, &mut self.u, &mut self.v)
    }

    /// 拆出一帧里的 NAL 单元：参数集存起来，分片拼成样本，其余（AUD、SEI 等）丢掉。返回是否关键帧
    fn split_access_unit(&mut self, data: &[u8]) -> DecoderResult<bool> {
        let mut sps: Vec<&[u8]> = Vec::new();
        let mut pps: Vec<&[u8]> = Vec::new();
        let mut is_idr = false;
        self.sample.clear();
        for unit in nal_units(data) {
            let Some(&header) = unit.first() else {
                continue;
            };
            // forbidden_zero_bit 置位的单元按规范是坏的，丢掉
            if header & 0x80 != 0 {
                continue;
            }
            match header & 0x1f {
                7 => sps.push(unit),
                8 => pps.push(unit),
                kind @ 1..=5 => {
                    is_idr |= kind == 5;
                    let len = u32::try_from(unit.len())
                        .map_err(|_| DecoderError::msg("无法解码 H.264：分片过大"))?;
                    self.sample.extend_from_slice(&len.to_be_bytes());
                    self.sample.extend_from_slice(unit);
                }
                _ => {}
            }
        }
        if sps.len() > MAX_PARAMETER_SETS || pps.len() > MAX_PARAMETER_SETS {
            return Err(DecoderError::msg("无法解码 H.264：参数集过多"));
        }
        // 只带 PPS 的帧沿用之前的 SPS，反之亦然
        for (cached, fresh) in [(&mut self.sps, sps), (&mut self.pps, pps)] {
            if !fresh.is_empty() && !cached.iter().map(Vec::as_slice).eq(fresh.iter().copied()) {
                *cached = fresh.iter().map(|unit| unit.to_vec()).collect();
                self.params_changed = true;
            }
        }
        Ok(is_idr)
    }

    /// 把样本交给 VideoToolbox，等它解完，拿回解出的图像
    fn decode_sample(&mut self) -> Result<CFRetained<CVPixelBuffer>, Failure> {
        self.prepare_session()?;
        let session = self
            .session
            .as_ref()
            .ok_or_else(|| Failure::Other(DecoderError::msg("无法解码 H.264：解码会话不存在")))?;
        let block = block_buffer(&self.sample)?;
        let sample = sample_buffer(&block, &session.format, self.sample.len())?;

        self.frame_number = self.frame_number.wrapping_add(1);
        let frame_number = self.frame_number;
        *session.lock_slot() = Slot {
            frame_number,
            ..Slot::default()
        };

        let mut info = VTDecodeInfoFlags::empty();
        // SAFETY: 会话和样本都有效；帧编号只当整数比较，不会被解引用。两个标志都不设，
        // VideoToolbox 在返回前就调用回调，不会按显示顺序压住帧
        let status = unsafe {
            session.session.decode_frame(
                &sample,
                VTDecodeFrameFlags::empty(),
                ptr::without_provenance_mut(frame_number),
                &mut info,
            )
        };
        // 个别解码器即使不允许也可能异步，等它真的做完再看结果
        // SAFETY: 会话有效
        let wait = unsafe { session.session.wait_for_asynchronous_frames() };
        check_session(status, "VTDecompressionSessionDecodeFrame")?;
        check_session(wait, "VTDecompressionSessionWaitForAsynchronousFrames")?;

        let slot = std::mem::take(&mut *session.lock_slot());
        match slot.status {
            None => Err(Failure::Other(DecoderError::msg(
                "H.264 解码失败：VideoToolbox 未输出图像",
            ))),
            Some(status) if status != 0 => {
                check_session(status, "VideoToolbox 输出回调")?;
                Err(Failure::Other(DecoderError::msg(format!(
                    "H.264 解码失败：OSStatus {status}"
                ))))
            }
            Some(_) if slot.dropped || (info.contains(VTDecodeInfoFlags::FrameDropped)) => Err(
                Failure::Other(DecoderError::msg("H.264 解码失败：VideoToolbox 丢弃了该帧")),
            ),
            Some(_) => slot.image.ok_or_else(|| {
                Failure::Other(DecoderError::msg("H.264 解码失败：VideoToolbox 未输出图像"))
            }),
        }
    }

    /// 备好当前参数集对应的会话：参数集变了就换格式描述，必要时重建会话
    fn prepare_session(&mut self) -> Result<(), Failure> {
        if self.sps.is_empty() || self.pps.is_empty() {
            return Err(Failure::Other(DecoderError::msg(
                "无法解码 H.264：尚未收到参数集（SPS、PPS），请等待关键帧",
            )));
        }
        if self.params_changed || self.session.is_none() {
            let format = match format_description(&self.sps, &self.pps) {
                Ok(format) => format,
                Err(e) => {
                    // 坏参数集不留着，免得后面的 P 帧拿它解出花屏
                    self.sps.clear();
                    self.pps.clear();
                    self.session = None;
                    return Err(Failure::Other(e));
                }
            };
            self.params_changed = false;
            let full_range = is_full_range(&format);
            // SAFETY: 格式描述有效
            let dimensions = unsafe { CMVideoFormatDescriptionGetDimensions(&format) };
            let (width, height) = (dimensions.width, dimensions.height);
            let max = i32::from(MAX_DIMENSION);
            if !(1..=max).contains(&width) || !(1..=max).contains(&height) {
                self.session = None;
                return Err(Failure::Other(DecoderError::msg(format!(
                    "无法解码 H.264：画面尺寸 {width}x{height} 超出范围"
                ))));
            }
            let reusable = self.session.as_ref().is_some_and(|session| {
                session.full_range == full_range
                    && session.dimensions == (width, height)
                    // SAFETY: 会话和格式描述都有效
                    && unsafe { session.session.can_accept_format_description(&format) }
            });
            if let Some(session) = self.session.as_mut().filter(|_| reusable) {
                session.format = format;
            } else {
                // 先放掉旧会话，再建新的，免得同时占两份硬件解码资源
                self.session = None;
                self.session = Some(
                    Session::new(format, full_range, (width, height)).map_err(Failure::Other)?,
                );
            }
        }
        Ok(())
    }
}

impl Default for VideoToolboxDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl H264Decoder for VideoToolboxDecoder {
    fn decode(&mut self, data: &[u8]) -> DecoderResult<DecodedFrame> {
        Ok(self.decode_yuv420(data)?.to_rgba())
    }

    fn decode_yuv420(&mut self, data: &[u8]) -> DecoderResult<Yuv420Frame> {
        let mut picture = Yuv420Frame::default();
        self.decode_access_unit(data, &mut picture)?;
        Ok(picture)
    }

    fn decode_yuv420_into(&mut self, data: &[u8], out: &mut Yuv420Frame) -> DecoderResult<()> {
        self.decode_access_unit(data, out)
    }

    fn supports_yuv420(&self) -> bool {
        true
    }

    fn reset(&mut self) {
        self.sps.clear();
        self.pps.clear();
        self.params_changed = false;
        self.session = None;
    }

    /// 同步解码，手上从来没有没解完的帧；参数集和会话留着，码流从下一个关键帧接着走
    fn discard_pending(&mut self) {}
}

/// 解码失败的两类：会话失效要重建，其余照常报错
enum Failure {
    SessionLost(i32),
    Other(DecoderError),
}

impl Failure {
    fn into_error(self) -> DecoderError {
        match self {
            Self::SessionLost(status) => DecoderError::msg(format!(
                "H.264 解码失败：VideoToolbox 会话已失效（{status}）"
            )),
            Self::Other(e) => e,
        }
    }
}

/// 失效（含解码器故障）单独标出来，调用方会丢掉会话重建
fn check_session(status: i32, what: &str) -> Result<(), Failure> {
    match status {
        0 => Ok(()),
        _ if status == kVTInvalidSessionErr || status == kVTVideoDecoderMalfunctionErr => {
            Err(Failure::SessionLost(status))
        }
        _ => Err(Failure::Other(DecoderError::msg(format!(
            "H.264 解码失败：{what} 返回 {status}"
        )))),
    }
}

/// 回调写、解码线程读的一格
#[derive(Default)]
struct Slot {
    /// 等的是哪一帧，别的帧的输出不收
    frame_number: usize,
    status: Option<i32>,
    dropped: bool,
    image: Option<CFRetained<CVImageBuffer>>,
}

/// 一个解码会话和它的格式描述
struct Session {
    session: CFRetained<VTDecompressionSession>,
    format: CFRetained<CMFormatDescription>,
    full_range: bool,
    dimensions: (i32, i32),
    /// 回调的落脚处。放在堆上地址不变，会话作废后才释放（见 Drop）
    slot: Box<Mutex<Slot>>,
}

// SAFETY: 里面只有 CF 对象（引用计数是原子的）和自己的 Mutex。VideoToolbox 的会话不绑定线程，
// 解码器只经 &mut self 使用，同一时刻只有一个线程调用会话；回调线程只碰 Mutex 里的 Slot
unsafe impl Send for Session {}

impl Session {
    fn new(
        format: CFRetained<CMFormatDescription>,
        full_range: bool,
        dimensions: (i32, i32),
    ) -> DecoderResult<Self> {
        let slot = Box::new(Mutex::new(Slot::default()));
        let callback = VTDecompressionOutputCallbackRecord {
            decompressionOutputCallback: Some(on_output),
            decompressionOutputRefCon: ptr::from_ref::<Mutex<Slot>>(&*slot).cast_mut().cast(),
        };

        // 优先硬件解码；用 Enable 而不是 Require，没有硬件时系统自动退回软件解码
        // SAFETY: 系统提供的常量字符串
        let hardware_key =
            unsafe { kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder };
        let specification = CFDictionary::<CFString, CFBoolean>::from_slices(
            &[hardware_key],
            &[CFBoolean::new(true)],
        );

        // 输出格式跟着码流声明的范围走（420f 或 420v）：VideoToolbox 只在两边范围不同时才缩放电平，
        // 范围一致就交出原样的采样值。Windows 的编码器有时不写全范围标记，选错格式会把值压缩或拉伸
        let pixel_format = if full_range {
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        } else {
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        };
        let pixel_format = CFNumber::new_i32(i32::from_ne_bytes(pixel_format.to_ne_bytes()));
        // SAFETY: 系统提供的常量字符串
        let format_key = unsafe { kCVPixelBufferPixelFormatTypeKey };
        let attributes =
            CFDictionary::<CFString, CFNumber>::from_slices(&[format_key], &[&pixel_format]);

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
        let session = NonNull::new(raw).filter(|_| status == 0).ok_or_else(|| {
            DecoderError::msg(format!("无法创建 H.264 解码会话：OSStatus {status}"))
        })?;
        // SAFETY: Create 成功时交出一个 +1 的引用，由 CFRetained 接管
        let session = unsafe { CFRetained::from_raw(session) };

        // 远程桌面要的是低延迟：告诉系统这是实时播放。只是提示，设置失败照样能解
        let yes: &CFType = CFBoolean::new(true);
        // SAFETY: 会话和常量都有效
        let status = unsafe {
            VTSessionSetProperty(&session, kVTDecompressionPropertyKey_RealTime, Some(yes))
        };
        if status != 0 {
            log::debug!("VideoToolbox 不接受实时解码设置：OSStatus {status}");
        }

        Ok(Self {
            session,
            format,
            full_range,
            dimensions,
            slot,
        })
    }

    fn lock_slot(&self) -> std::sync::MutexGuard<'_, Slot> {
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

/// VideoToolbox 每解出一帧调用一次，可能在它自己的线程上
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
    if frame_ref.addr() != slot.frame_number {
        return;
    }
    slot.status = Some(status);
    slot.dropped =
        flags.intersects(VTDecodeInfoFlags::FrameDropped | VTDecodeInfoFlags::FrameInterrupted);
    // SAFETY: 回调期间 image 有效；retain 一次，留到解码线程取走
    slot.image = NonNull::new(image).map(|image| unsafe { CFRetained::retain(image) });
}

/// 按参数集建格式描述
fn format_description(
    sps: &[Vec<u8>],
    pps: &[Vec<u8>],
) -> DecoderResult<CFRetained<CMFormatDescription>> {
    let units: Vec<&[u8]> = sps
        .iter()
        .chain(pps)
        .map(Vec::as_slice)
        .filter(|unit| !unit.is_empty())
        .collect();
    let pointers: Vec<NonNull<u8>> = units
        .iter()
        .map(|unit| NonNull::from(*unit).cast())
        .collect();
    let sizes: Vec<usize> = units.iter().map(|unit| unit.len()).collect();
    if units.len() < 2 {
        return Err(DecoderError::msg("无法解码 H.264：参数集为空"));
    }
    let mut raw: *const CMFormatDescription = ptr::null();
    // SAFETY: pointers、sizes 一一对应，指向的切片在调用期间有效；4 是样本里长度前缀的字节数
    let status = unsafe {
        CMVideoFormatDescriptionCreateFromH264ParameterSets(
            None,
            units.len(),
            NonNull::from(pointers.as_slice()).cast(),
            NonNull::from(sizes.as_slice()).cast(),
            4,
            NonNull::from(&mut raw),
        )
    };
    let format = NonNull::new(raw.cast_mut())
        .filter(|_| status == 0)
        .ok_or_else(|| {
            DecoderError::msg(format!("无法解码 H.264：参数集无效（OSStatus {status}）"))
        })?;
    // SAFETY: Create 成功时交出一个 +1 的引用
    Ok(unsafe { CFRetained::from_raw(format) })
}

/// 码流的 VUI 是否声明了全范围。没写就是有限范围（H.264 规范的默认值）
fn is_full_range(format: &CMFormatDescription) -> bool {
    // SAFETY: 格式描述和常量键都有效
    let value = unsafe { format.extension(kCMFormatDescriptionExtension_FullRangeVideo) };
    value
        .as_deref()
        .and_then(CFType::downcast_ref::<CFBoolean>)
        .is_some_and(CFBoolean::as_bool)
}

/// 把样本拷进 CoreMedia 自己分配的内存。VideoToolbox 可能在返回后还拿着它，不能借用我们的缓冲区
fn block_buffer(sample: &[u8]) -> Result<CFRetained<CMBlockBuffer>, Failure> {
    let fail = |status| {
        Failure::Other(DecoderError::msg(format!(
            "H.264 解码失败：无法创建数据块（OSStatus {status}）"
        )))
    };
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
    let block = NonNull::new(raw)
        .filter(|_| status == 0)
        .ok_or_else(|| fail(status))?;
    // SAFETY: Create 成功时交出一个 +1 的引用
    let block = unsafe { CFRetained::from_raw(block) };
    let source = NonNull::from(sample).cast::<c_void>();
    // SAFETY: 源切片有效，长度与数据块一致
    let status = unsafe { CMBlockBuffer::replace_data_bytes(source, &block, 0, sample.len()) };
    if status != 0 {
        return Err(fail(status));
    }
    Ok(block)
}

fn sample_buffer(
    block: &CMBlockBuffer,
    format: &CMFormatDescription,
    size: usize,
) -> Result<CFRetained<CMSampleBuffer>, Failure> {
    let mut raw: *mut CMSampleBuffer = ptr::null_mut();
    // SAFETY: 数据块和格式描述有效；一个样本、不带时间，大小数组指向本地变量
    let status = unsafe {
        CMSampleBuffer::create_ready(
            None,
            Some(block),
            Some(format),
            1,
            0,
            ptr::null(),
            1,
            &size,
            NonNull::from(&mut raw),
        )
    };
    let sample = NonNull::new(raw).filter(|_| status == 0).ok_or_else(|| {
        Failure::Other(DecoderError::msg(format!(
            "H.264 解码失败：无法创建样本（OSStatus {status}）"
        )))
    })?;
    // SAFETY: Create 成功时交出一个 +1 的引用
    Ok(unsafe { CFRetained::from_raw(sample) })
}

/// 锁住像素缓冲区只读；离开作用域时解锁，出错返回也一样
struct Locked<'a>(&'a CVPixelBuffer);

impl<'a> Locked<'a> {
    fn new(buffer: &'a CVPixelBuffer) -> DecoderResult<Self> {
        // SAFETY: 缓冲区有效
        let status =
            unsafe { CVPixelBufferLockBaseAddress(buffer, CVPixelBufferLockFlags::ReadOnly) };
        if status != kCVReturnSuccess {
            return Err(DecoderError::msg(format!(
                "H.264 解码失败：无法读取解码结果（CVReturn {status}）"
            )));
        }
        Ok(Self(buffer))
    }

    /// 第 `plane` 个平面的前 `rows` 行和行跨度；平面比要求的小时返回 None
    fn plane(&self, plane: usize, min_width_bytes: usize, rows: usize) -> Option<(&[u8], usize)> {
        let stride = CVPixelBufferGetBytesPerRowOfPlane(self.0, plane);
        if stride < min_width_bytes || CVPixelBufferGetHeightOfPlane(self.0, plane) < rows {
            return None;
        }
        let len = stride.checked_mul(rows)?;
        let base = NonNull::new(CVPixelBufferGetBaseAddressOfPlane(self.0, plane).cast::<u8>())?;
        // SAFETY: 缓冲区已锁定，平面至少有 rows 行、每行 stride 字节，锁定期间（&self 的生命周期内）有效
        Some((
            unsafe { std::slice::from_raw_parts(base.as_ptr(), len) },
            stride,
        ))
    }
}

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        // SAFETY: new 里成功加了同样标志的锁
        unsafe { CVPixelBufferUnlockBaseAddress(self.0, CVPixelBufferLockFlags::ReadOnly) };
    }
}

/// 把 NV12 图像拷成 Y、U、V 三个平面。宽高用 VideoToolbox 给的（已按 SPS 裁剪），只会大于等于目标区域
fn copy_planes(
    image: &CVPixelBuffer,
    out: &mut Yuv420Frame,
    u: &mut Vec<u8>,
    v: &mut Vec<u8>,
) -> DecoderResult<()> {
    let bad = || DecoderError::msg("H.264 解码失败：解码结果的格式不符合预期");
    let format = CVPixelBufferGetPixelFormatType(image);
    if !(format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        || format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        || CVPixelBufferGetPlaneCount(image) != 2
    {
        return Err(bad());
    }
    let (width, height) = (CVPixelBufferGetWidth(image), CVPixelBufferGetHeight(image));
    let (Ok(width16), Ok(height16)) = (u16::try_from(width), u16::try_from(height)) else {
        return Err(bad());
    };
    if !(1..=MAX_DIMENSION).contains(&width16) || !(1..=MAX_DIMENSION).contains(&height16) {
        return Err(bad());
    }
    let (chroma_width, chroma_height) = (width.div_ceil(2), height.div_ceil(2));
    if CVPixelBufferGetWidthOfPlane(image, 0) < width
        || CVPixelBufferGetWidthOfPlane(image, 1) < chroma_width
    {
        return Err(bad());
    }

    let locked = Locked::new(image)?;
    let (luma, luma_stride) = locked.plane(0, width, height).ok_or_else(bad)?;
    let (chroma, chroma_stride) = locked
        .plane(1, chroma_width * 2, chroma_height)
        .ok_or_else(bad)?;

    // 交错的 CbCr 拆成 U、V。按行处理，编译器能向量化
    let plane_len = chroma_width * chroma_height;
    u.resize(plane_len, 0);
    v.resize(plane_len, 0);
    let rows = chroma.chunks(chroma_stride).zip(
        u.chunks_exact_mut(chroma_width)
            .zip(v.chunks_exact_mut(chroma_width)),
    );
    for (row, (u_row, v_row)) in rows {
        for (&[cb, cr], (u, v)) in row
            .as_chunks::<2>()
            .0
            .iter()
            .zip(u_row.iter_mut().zip(v_row.iter_mut()))
        {
            *u = cb;
            *v = cr;
        }
    }
    out.refill(width16, height16, luma, luma_stride, u, v, chroma_width)
}

/// 输入里的 NAL 单元：MS-RDPEGFX 规定 Annex B（3 或 4 字节起始码），也兼容每个单元前 4 字节长度的 AVC 格式
fn nal_units(data: &[u8]) -> NalUnits<'_> {
    if ironrdp_egfx::pdu::is_avc_format(data) {
        NalUnits::Avc(data)
    } else {
        // 第一个起始码之前的内容不属于任何单元
        NalUnits::AnnexB(find_start_code(data).map_or(&[][..], |(_, after)| after))
    }
}

/// 剩下还没读的输入
enum NalUnits<'a> {
    Avc(&'a [u8]),
    AnnexB(&'a [u8]),
}

impl<'a> Iterator for NalUnits<'a> {
    type Item = &'a [u8];

    fn next(&mut self) -> Option<&'a [u8]> {
        match self {
            // is_avc_format 已确认长度前缀首尾相接、正好到结尾，这里仍按不可信处理
            Self::Avc(rest) => {
                let (len, tail) = rest.split_first_chunk::<4>()?;
                let len = usize::try_from(u32::from_be_bytes(*len)).ok()?;
                let (unit, tail) = tail.split_at_checked(len)?;
                *rest = tail;
                Some(unit)
            }
            Self::AnnexB(rest) => {
                if rest.is_empty() {
                    return None;
                }
                let (unit, tail) = find_start_code(rest).unwrap_or((rest, &[]));
                *rest = tail;
                // 4 字节起始码多出的 0 和填充的 0 都落在上一个单元末尾；单元本身不会以 0 结尾
                let end = unit
                    .iter()
                    .rposition(|&byte| byte != 0)
                    .map_or(0, |last| last + 1);
                unit.get(..end)
            }
        }
    }
}

/// 找 `00 00 01`，返回它前面和后面的内容
fn find_start_code(data: &[u8]) -> Option<(&[u8], &[u8])> {
    let at = data.windows(3).position(|window| window == [0, 0, 1])?;
    Some((&data[..at], &data[at + 3..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合成图案（ffmpeg 的 libx264 编码的纯色块）：320x192，5 帧，一个 IDR 加 4 个 P 帧，
    /// 每帧 3 个分片，带 AUD、SEI。左边 64 列 (Y,U,V)=(10,40,230)，右边 64 列 (245,220,30)，其余 (60,90,160)；
    /// 第 i 帧在第 80～111 行、第 64+32i～95+32i 列有一个 (200,128,128) 的标记块
    const FULL: &[u8] = include_bytes!("h264_testdata/full.h264");
    /// 同一码流，只是 VUI 里没有全范围标记（像素数据逐字节相同）
    const NO_RANGE: &[u8] = include_bytes!("h264_testdata/norange.h264");
    /// 176x144，2 帧，同样的图案，带全范围标记：测试中途换分辨率
    const SMALL: &[u8] = include_bytes!("h264_testdata/small.h264");
    /// 8208x32，一帧纯灰：超过 8192 的上限
    const WIDE: &[u8] = include_bytes!("h264_testdata/wide.h264");

    /// 按 AUD 把码流切成一帧一段
    fn access_units(stream: &[u8]) -> Vec<&[u8]> {
        let mut starts = Vec::new();
        let mut at = 0;
        while let Some(pos) = stream[at..].windows(4).position(|w| w == [0, 0, 1, 0x09]) {
            let start = at + pos;
            // 4 字节起始码把前面的 0 也算进来
            starts.push(if start > 0 && stream[start - 1] == 0 {
                start - 1
            } else {
                start
            });
            at = start + 4;
        }
        starts.push(stream.len());
        starts.windows(2).map(|w| &stream[w[0]..w[1]]).collect()
    }

    fn pixel(frame: &Yuv420Frame, x: usize, y: usize) -> (u8, u8, u8) {
        (
            frame.luma_row(y).unwrap()[x],
            frame.u_row(y / 2).unwrap()[x / 2],
            frame.v_row(y / 2).unwrap()[x / 2],
        )
    }

    fn assert_near(actual: (u8, u8, u8), expected: (u8, u8, u8), what: &str) {
        let near = |a: u8, b: u8| a.abs_diff(b) <= 3;
        assert!(
            near(actual.0, expected.0) && near(actual.1, expected.1) && near(actual.2, expected.2),
            "{what}: 得到 {actual:?}，应为 {expected:?}"
        );
    }

    /// 检查第 `index` 帧的图案，含标记块位置
    fn check_pattern(frame: &Yuv420Frame, width: usize, index: usize) {
        assert_near(pixel(frame, 20, 40), (10, 40, 230), "左边");
        assert_near(pixel(frame, width - 20, 40), (245, 220, 30), "右边");
        assert_near(pixel(frame, 100, 20), (60, 90, 160), "背景");
        for slot in 0..(width - 128) / 32 {
            let actual = pixel(frame, 64 + 32 * slot + 16, 96);
            let expected = if slot == index {
                (200, 128, 128)
            } else {
                (60, 90, 160)
            };
            assert_near(
                actual,
                expected,
                &format!("第 {index} 帧的标记块位置 {slot}"),
            );
        }
    }

    fn decode_all(decoder: &mut VideoToolboxDecoder, stream: &[u8], width: u16, height: u16) {
        let mut frame = Yuv420Frame::default();
        for (index, unit) in access_units(stream).into_iter().enumerate() {
            decoder.decode_yuv420_into(unit, &mut frame).unwrap();
            assert_eq!((frame.width(), frame.height()), (width, height));
            check_pattern(&frame, usize::from(width), index);
        }
    }

    #[test]
    fn decodes_frames_in_order_and_reuses_parameter_sets() {
        let units = access_units(FULL);
        assert_eq!(units.len(), 5);
        // 只有第一帧带参数集，后面的 P 帧靠缓存的
        assert!(
            units[1..]
                .iter()
                .all(|unit| !unit.windows(4).any(|w| w == [0, 0, 1, 0x67]))
        );
        decode_all(&mut VideoToolboxDecoder::new(), FULL, 320, 192);
    }

    #[test]
    fn keeps_samples_when_range_flag_is_unset() {
        // 没有全范围标记时按有限范围输出（420v），值不缩放：10 和 245 都在有限范围之外，被转换就会变
        let mut decoder = VideoToolboxDecoder::new();
        decode_all(&mut decoder, NO_RANGE, 320, 192);
        assert!(!decoder.session.as_ref().unwrap().full_range);
        let mut decoder = VideoToolboxDecoder::new();
        decode_all(&mut decoder, FULL, 320, 192);
        assert!(decoder.session.as_ref().unwrap().full_range);
    }

    #[test]
    fn handles_resolution_change() {
        let mut decoder = VideoToolboxDecoder::new();
        decode_all(&mut decoder, FULL, 320, 192);
        decode_all(&mut decoder, SMALL, 176, 144);
        decode_all(&mut decoder, NO_RANGE, 320, 192);
    }

    #[test]
    fn accepts_length_prefixed_input() {
        let mut decoder = VideoToolboxDecoder::new();
        let mut frame = Yuv420Frame::default();
        for (index, unit) in access_units(FULL).into_iter().enumerate() {
            let mut avc = Vec::new();
            for nal in nal_units(unit) {
                avc.extend_from_slice(&u32::try_from(nal.len()).unwrap().to_be_bytes());
                avc.extend_from_slice(nal);
            }
            assert!(ironrdp_egfx::pdu::is_avc_format(&avc));
            decoder.decode_yuv420_into(&avc, &mut frame).unwrap();
            check_pattern(&frame, 320, index);
        }
    }

    #[test]
    fn recovers_after_reset_and_errors() {
        let units = access_units(FULL);
        let mut decoder = VideoToolboxDecoder::new();
        let mut frame = Yuv420Frame::default();
        // 还没有参数集的 P 帧
        assert!(decoder.decode_yuv420_into(units[1], &mut frame).is_err());
        decoder.decode_yuv420_into(units[0], &mut frame).unwrap();
        decoder.decode_yuv420_into(units[1], &mut frame).unwrap();
        decoder.reset();
        assert!(decoder.decode_yuv420_into(units[2], &mut frame).is_err());
        decoder.decode_yuv420_into(units[0], &mut frame).unwrap();
        check_pattern(&frame, 320, 0);
        // 坏数据之后，关键帧照样能解
        let mut broken = units[1].to_vec();
        let len = broken.len();
        broken[len / 2..].fill(0xa5);
        let _ = decoder.decode_yuv420_into(&broken, &mut frame);
        decoder.decode_yuv420_into(units[0], &mut frame).unwrap();
        check_pattern(&frame, 320, 0);
        // 会话丢了（如睡眠唤醒）也一样
        decoder.session = None;
        decoder.decode_yuv420_into(units[0], &mut frame).unwrap();
        check_pattern(&frame, 320, 0);
        // RGBA 接口：第 0 帧左边的颜色
        let rgba = decoder.decode(units[0]).unwrap();
        assert_eq!((rgba.width(), rgba.height()), (320, 192));
    }

    #[test]
    fn rejects_garbage_without_panicking() {
        let idr = access_units(FULL)[0];
        let mut decoder = VideoToolboxDecoder::new();
        let mut frame = Yuv420Frame::default();
        let cases: Vec<Vec<u8>> = vec![
            Vec::new(),
            vec![0, 0, 1],
            vec![0, 0, 0, 1, 0x65],
            vec![0, 0, 0, 1, 0x67, 0, 0, 1, 0x68, 0, 0, 1, 0x65, 0x88],
            vec![0xff; 64],
            vec![0, 0, 0, 2, 0x67, 0x42],
            (0..=255u8).cycle().take(4096).collect(),
        ];
        for case in &cases {
            assert!(
                decoder.decode_yuv420_into(case, &mut frame).is_err(),
                "{case:?}"
            );
        }
        // 截断的关键帧，每种长度都试
        for len in (0..idr.len()).step_by(7) {
            let _ = decoder.decode_yuv420_into(&idr[..len], &mut frame);
        }
        // 每个字节都翻一次
        for at in 0..idr.len() {
            let mut bad = idr.to_vec();
            bad[at] ^= 0x5a;
            let _ = decoder.decode_yuv420_into(&bad, &mut frame);
        }
        decoder.reset();
        decoder.decode_yuv420_into(idr, &mut frame).unwrap();
        check_pattern(&frame, 320, 0);
    }

    #[test]
    fn rejects_oversized_pictures() {
        // 8208x32 的一帧灰色画面：宽度超过上限，建会话之前就要拒绝
        let mut decoder = VideoToolboxDecoder::new();
        let mut frame = Yuv420Frame::default();
        assert!(decoder.decode_yuv420_into(WIDE, &mut frame).is_err());
        assert!(decoder.session.is_none());
    }
}
