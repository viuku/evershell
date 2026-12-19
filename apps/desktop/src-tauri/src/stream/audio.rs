//! 串流的声音：Opus 解码、抖动缓冲、低延迟播放。
//!
//! - **解码用系统自带的 AudioToolbox**（`kAudioFormatOpus` 的 AudioConverter），不打包第三方 Opus 库。
//!   2026-12-18 在 macOS 27 上试过：每包 2.5～20 毫秒的立体声 48 kHz 都能编能解，坏数据只返回错误、不崩。
//!   以后做 Windows 版再挑宽松协议的库（libopus 是 BSD-3-Clause）。
//! - **只做立体声 48 kHz**：高性能组件（airhand 的被控端）编的就是 48 kHz 立体声。环绕声（Opus 多流）以后再说。
//! - **播放**用系统的默认输出单元（AudioUnit 的 DefaultOutput），它自己跟着系统的默认输出设备走，换耳机、
//!   接显示器不用我们管；IO 缓冲尽量设小（约 5 毫秒）。没有输出设备、或者设备没了导致停下时不报错，
//!   每隔 2 秒在收到新数据时重试，期间照常解码、丢弃。
//! - **抖动缓冲**（[`JitterBuffer`]，不碰系统接口、单独测试）：先攒到目标量（30 毫秒）再开始放；
//!   放空了补静音，并重新攒够目标量；攒多了（网络卡一下后一起到）追回来：超过上限马上丢到目标量，
//!   长时间偏多就分小段丢，不让延迟越积越多。
//!
//! 服务器发来的包是不可信输入：大小有上限，解不了的包当作丢包补静音。

use std::collections::VecDeque;

/// 采样率和声道数，固定
pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: usize = 2;
/// 一个 Opus 包最多多大。规范里一帧最多 1275 字节、一包最多 120 毫秒，实际的包远小于此
pub const MAX_PACKET_BYTES: usize = 4000;
/// 一个包最多解出多少个采样（每声道）：120 毫秒
pub const MAX_PACKET_FRAMES: usize = 5760;
/// 抖动缓冲攒到多少再开始放
pub const TARGET_MS: u32 = 30;
/// 超过这么多立刻丢到目标量
pub const MAX_MS: u32 = 120;

/// 毫秒换成采样数（每声道）
pub const fn ms_to_frames(ms: u32) -> usize {
    (SAMPLE_RATE / 1000 * ms) as usize
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AudioError {
    #[error("本机不支持高性能模式的声音播放")]
    Unsupported,
    #[error("无法播放声音：{0}")]
    Output(String),
    #[error("声音解码失败：{0}")]
    Decode(String),
}

/// 累计计数
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct AudioStats {
    /// 收到的包、解不了的包、丢了的包（协议层报的丢包）
    pub packets: u64,
    pub decode_errors: u64,
    pub lost: u64,
    /// 缓冲里现在有多少毫秒
    pub buffered_ms: f64,
    /// 放空了几次
    pub underruns: u64,
    /// 为追赶丢掉的毫秒数
    pub dropped_ms: f64,
    /// 系统的输出单元是否在运行（没有输出设备时为 false）
    pub playing: bool,
}

// ---------------------------------------------------------------- 抖动缓冲

/// 交错的立体声采样（L R L R …）。只按「帧」（一个时刻的左右两个采样）进出
pub struct JitterBuffer {
    samples: VecDeque<f32>,
    target: usize,
    max: usize,
    /// 正在放；放空后回到「攒」的状态
    playing: bool,
    /// 连续多久缓冲量偏高（超过目标的 1.5 倍），单位：帧
    high_for: usize,
    pub underruns: u64,
    pub dropped_frames: u64,
}

impl JitterBuffer {
    /// `target`、`max` 以帧为单位
    pub fn new(target: usize, max: usize) -> Self {
        let target = target.max(1);
        Self {
            samples: VecDeque::with_capacity((max + MAX_PACKET_FRAMES) * CHANNELS),
            target,
            max: max.max(target),
            playing: false,
            high_for: 0,
            underruns: 0,
            dropped_frames: 0,
        }
    }

    pub fn buffered_frames(&self) -> usize {
        self.samples.len() / CHANNELS
    }

    /// 放进解出来的采样（交错立体声，长度不是 2 的倍数时多出的那个丢掉）
    pub fn push(&mut self, interleaved: &[f32]) {
        let whole = interleaved.len() - interleaved.len() % CHANNELS;
        self.samples.extend(&interleaved[..whole]);
        if self.buffered_frames() > self.max {
            // 网络卡了一阵后积压的一起到了：直接丢掉最旧的，回到目标量
            self.drop_oldest(self.buffered_frames() - self.target);
        }
    }

    /// 取出 `out.len()` 个采样（交错立体声）给声卡。还在攒或者不够时补静音
    pub fn pull(&mut self, out: &mut [f32]) {
        let want = out.len() / CHANNELS;
        if !self.playing {
            if self.buffered_frames() < self.target {
                out.fill(0.0);
                return;
            }
            self.playing = true;
        }
        let have = self.buffered_frames().min(want);
        for (slot, sample) in out.iter_mut().zip(self.samples.drain(..have * CHANNELS)) {
            *slot = sample;
        }
        out[have * CHANNELS..].fill(0.0);
        if have < want {
            // 放空了：补静音，重新攒够再放，免得一点一点断断续续
            self.underruns += 1;
            self.playing = false;
            self.high_for = 0;
            return;
        }
        self.catch_up(want);
    }

    /// 缓冲一直偏多（比如对方的时钟稍快、或者卡顿后补发的没超过上限）：超过目标的 1.5 倍持续 1 秒，
    /// 就每次丢 2 毫秒，直到回到目标量。每次丢得少，听起来只是极短的一下
    fn catch_up(&mut self, pulled: usize) {
        let high = self.target + self.target / 2;
        if self.high_for < SAMPLE_RATE as usize {
            self.high_for = if self.buffered_frames() > high { self.high_for + pulled } else { 0 };
            return;
        }
        // 正在追：追到目标量为止
        let excess = self.buffered_frames().saturating_sub(self.target);
        if excess == 0 {
            self.high_for = 0;
            return;
        }
        self.drop_oldest(ms_to_frames(2).min(excess));
    }

    fn drop_oldest(&mut self, frames: usize) {
        let frames = frames.min(self.buffered_frames());
        self.samples.drain(..frames * CHANNELS);
        self.dropped_frames += frames as u64;
    }
}

#[cfg(target_os = "macos")]
pub use mac::{AudioPlayer, OpusDecoder};

#[cfg(not(target_os = "macos"))]
mod unsupported {
    use super::{AudioError, AudioStats};

    /// 其他平台的占位：声音播放只做了 Mac 版
    pub struct AudioPlayer {
        _private: (),
    }

    impl AudioPlayer {
        pub fn new(_samples_per_frame: u32) -> Result<Self, AudioError> {
            Err(AudioError::Unsupported)
        }

        pub fn push(&self, _packet: Option<&[u8]>) {}

        pub fn stats(&self) -> AudioStats {
            AudioStats::default()
        }
    }
}
#[cfg(not(target_os = "macos"))]
pub use unsupported::AudioPlayer;

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::ptr::{self, NonNull};
    use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
    use std::time::{Duration, Instant};

    use objc2_audio_toolbox::{
        AURenderCallbackStruct, AudioComponentDescription, AudioComponentFindNext, AudioComponentInstanceDispose,
        AudioComponentInstanceNew, AudioConverterDispose, AudioConverterFillComplexBuffer, AudioConverterNew,
        AudioConverterRef, AudioConverterReset, AudioOutputUnitStart, AudioOutputUnitStop, AudioUnit,
        AudioUnitGetProperty, AudioUnitInitialize, AudioUnitRenderActionFlags, AudioUnitSetProperty,
        AudioUnitUninitialize, kAudioOutputUnitProperty_IsRunning, kAudioUnitManufacturer_Apple,
        kAudioUnitProperty_SetRenderCallback, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Global,
        kAudioUnitScope_Input, kAudioUnitSubType_DefaultOutput, kAudioUnitType_Output,
    };
    use objc2_core_audio_types::{
        AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioStreamPacketDescription, AudioTimeStamp,
        kAudioFormatFlagIsFloat, kAudioFormatFlagIsPacked, kAudioFormatLinearPCM, kAudioFormatOpus,
    };

    use super::{
        AudioError, AudioStats, CHANNELS, JitterBuffer, MAX_MS, MAX_PACKET_BYTES, MAX_PACKET_FRAMES, SAMPLE_RATE,
        TARGET_MS, ms_to_frames,
    };

    /// 输入回调告诉系统「这一包已经给完了」用的状态码（自己定的，不和系统的冲突）。系统把它原样返回给我们
    const NO_MORE_INPUT: i32 = i32::from_be_bytes(*b"esNM");
    /// 设备的 IO 缓冲大小（`kAudioDevicePropertyBufferFrameSize`，CoreAudio 的常量 'fsiz'），不为它单独引入 CoreAudio 的绑定
    const BUFFER_FRAME_SIZE: u32 = u32::from_be_bytes(*b"fsiz");
    /// 想要的 IO 缓冲：240 帧 = 5 毫秒。设备不接受就用它的默认值（通常 512 帧，约 10 毫秒）
    const IO_FRAMES: u32 = 240;
    /// 没在放（没有输出设备、设备没了）时，多久重试一次
    const RETRY: Duration = Duration::from_secs(2);

    fn pcm_format() -> AudioStreamBasicDescription {
        let bytes = (CHANNELS * size_of::<f32>()) as u32;
        AudioStreamBasicDescription {
            mSampleRate: f64::from(SAMPLE_RATE),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: bytes,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytes,
            mChannelsPerFrame: CHANNELS as u32,
            mBitsPerChannel: 32,
            mReserved: 0,
        }
    }

    // ------------------------------------------------------------ Opus 解码

    /// 系统的 Opus 解码器：一次进一包，出交错的立体声 f32
    pub struct OpusDecoder {
        converter: AudioConverterRef,
        out: Vec<f32>,
    }

    // SAFETY: AudioConverter 不绑定线程；只经 &mut self 使用，同一时刻只有一个线程调用
    unsafe impl Send for OpusDecoder {}

    /// 输入回调读的一包
    struct Input<'a> {
        packet: &'a [u8],
        given: bool,
        desc: AudioStreamPacketDescription,
    }

    impl OpusDecoder {
        /// `samples_per_frame`：每包多少个采样（每声道），由协议层给（airhand 是 960，即 20 毫秒）
        pub fn new(samples_per_frame: u32) -> Result<Self, AudioError> {
            if !(120..=MAX_PACKET_FRAMES as u32).contains(&samples_per_frame) {
                return Err(AudioError::Decode(format!("每包采样数 {samples_per_frame} 超出范围")));
            }
            let opus = AudioStreamBasicDescription {
                mSampleRate: f64::from(SAMPLE_RATE),
                mFormatID: kAudioFormatOpus,
                mFormatFlags: 0,
                mBytesPerPacket: 0,
                mFramesPerPacket: samples_per_frame,
                mBytesPerFrame: 0,
                mChannelsPerFrame: CHANNELS as u32,
                mBitsPerChannel: 0,
                mReserved: 0,
            };
            let pcm = pcm_format();
            let mut converter: AudioConverterRef = ptr::null_mut();
            // SAFETY: 两个格式描述和输出指针都指向本地变量
            let status =
                unsafe { AudioConverterNew(NonNull::from(&opus), NonNull::from(&pcm), NonNull::from(&mut converter)) };
            if status != 0 || converter.is_null() {
                return Err(AudioError::Decode(format!("系统不支持 Opus 解码（OSStatus {status}）")));
            }
            Ok(Self { converter, out: vec![0.0; MAX_PACKET_FRAMES * CHANNELS] })
        }

        /// 解一包，返回交错的立体声采样（可能为空：解码器刚开始时会先吞掉一小段）
        pub fn decode(&mut self, packet: &[u8]) -> Result<&[f32], AudioError> {
            if packet.is_empty() || packet.len() > MAX_PACKET_BYTES {
                return Err(AudioError::Decode(format!("包的大小不正确（{} 字节）", packet.len())));
            }
            let mut input = Input {
                packet,
                given: false,
                desc: AudioStreamPacketDescription { mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: 0 },
            };
            let mut frames = MAX_PACKET_FRAMES as u32;
            let mut list = AudioBufferList {
                mNumberBuffers: 1,
                mBuffers: [AudioBuffer {
                    mNumberChannels: CHANNELS as u32,
                    mDataByteSize: (self.out.len() * size_of::<f32>()) as u32,
                    mData: self.out.as_mut_ptr().cast(),
                }],
            };
            // SAFETY: 转换器有效；input 和 list 在调用期间有效，list 指向 self.out，大小写在 mDataByteSize 里；
            // 输入回调只读 input
            let status = unsafe {
                AudioConverterFillComplexBuffer(
                    self.converter,
                    Some(feed),
                    ptr::from_mut(&mut input).cast(),
                    NonNull::from(&mut frames),
                    NonNull::from(&mut list),
                    ptr::null_mut(),
                )
            };
            if status != 0 && status != NO_MORE_INPUT {
                // 坏包可能让解码器卡在中间状态，重置一下，下一包从头来
                // SAFETY: 转换器有效
                unsafe { AudioConverterReset(self.converter) };
                return Err(AudioError::Decode(format!("OSStatus {status}")));
            }
            // 系统写了多少以它改过的 frames 为准，再按缓冲区实际大小夹一下
            let len = (frames as usize * CHANNELS).min(self.out.len());
            Ok(&self.out[..len])
        }
    }

    impl Drop for OpusDecoder {
        fn drop(&mut self) {
            // SAFETY: 转换器有效，之后不再使用
            unsafe { AudioConverterDispose(self.converter) };
        }
    }

    /// 转换器要输入时调用：第一次给出整包，之后报「没有了」
    unsafe extern "C-unwind" fn feed(
        _converter: AudioConverterRef,
        packets: NonNull<u32>,
        data: NonNull<AudioBufferList>,
        descriptions: *mut *mut AudioStreamPacketDescription,
        user: *mut c_void,
    ) -> i32 {
        // SAFETY: user 是 decode 里 Input 的地址，调用期间有效；其余指针由系统给，按文档可写
        unsafe {
            let input = &mut *user.cast::<Input<'_>>();
            if input.given {
                *packets.as_ptr() = 0;
                return NO_MORE_INPUT;
            }
            input.given = true;
            input.desc.mDataByteSize = input.packet.len() as u32;
            let list = &mut *data.as_ptr();
            list.mNumberBuffers = 1;
            list.mBuffers[0] = AudioBuffer {
                mNumberChannels: CHANNELS as u32,
                mDataByteSize: input.packet.len() as u32,
                mData: input.packet.as_ptr().cast_mut().cast(),
            };
            if !descriptions.is_null() {
                *descriptions = ptr::from_mut(&mut input.desc);
            }
            *packets.as_ptr() = 1;
        }
        0
    }

    // ------------------------------------------------------------ 播放

    struct Shared {
        buffer: Mutex<JitterBuffer>,
    }

    impl Shared {
        fn buffer(&self) -> MutexGuard<'_, JitterBuffer> {
            self.buffer.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    /// 系统的输出单元。丢掉时停下、释放
    struct Output {
        unit: AudioUnit,
        /// 交给渲染回调的 `Arc<Shared>`，输出单元释放之后才收回
        refcon: *const Shared,
    }

    // SAFETY: AudioUnit 的句柄不绑定线程，只在持有 AudioPlayer 的锁时启停、释放
    unsafe impl Send for Output {}

    impl Output {
        fn start(shared: &Arc<Shared>) -> Result<Self, AudioError> {
            let fail = |what: &str, status: i32| AudioError::Output(format!("{what}（OSStatus {status}）"));
            let description = AudioComponentDescription {
                componentType: kAudioUnitType_Output,
                componentSubType: kAudioUnitSubType_DefaultOutput,
                componentManufacturer: kAudioUnitManufacturer_Apple,
                componentFlags: 0,
                componentFlagsMask: 0,
            };
            // SAFETY: 描述指向本地变量
            let component = unsafe { AudioComponentFindNext(ptr::null_mut(), NonNull::from(&description)) };
            if component.is_null() {
                return Err(AudioError::Output("找不到系统的默认输出".into()));
            }
            let mut unit: AudioUnit = ptr::null_mut();
            // SAFETY: component 有效，输出指针指向本地变量
            let status = unsafe { AudioComponentInstanceNew(component, NonNull::from(&mut unit)) };
            if status != 0 || unit.is_null() {
                return Err(fail("无法创建输出单元", status));
            }
            let refcon = Arc::into_raw(shared.clone());
            let output = Self { unit, refcon };
            let format = pcm_format();
            output.set(kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, &format).map_err(|s| fail("输出格式不被接受", s))?;
            let callback = AURenderCallbackStruct { inputProc: Some(render), inputProcRefCon: refcon.cast_mut().cast() };
            output.set(kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, &callback).map_err(|s| fail("无法设置回调", s))?;
            // 缓冲尽量小，降低延迟；设备不接受就算了
            if let Err(status) = output.set(BUFFER_FRAME_SIZE, kAudioUnitScope_Global, &IO_FRAMES) {
                log::debug!("输出设备不接受 {IO_FRAMES} 帧的缓冲（OSStatus {status}），用它的默认值");
            }
            // SAFETY: 单元有效
            let status = unsafe { AudioUnitInitialize(output.unit) };
            if status != 0 {
                return Err(fail("无法初始化输出（可能没有可用的输出设备）", status));
            }
            // SAFETY: 单元有效、已初始化
            let status = unsafe { AudioOutputUnitStart(output.unit) };
            if status != 0 {
                return Err(fail("无法开始播放", status));
            }
            Ok(output)
        }

        fn set<T>(&self, property: u32, scope: u32, value: &T) -> Result<(), i32> {
            // SAFETY: 单元有效；value 是该属性要的类型（调用方保证），大小按类型算
            let status = unsafe {
                AudioUnitSetProperty(self.unit, property, scope, 0, ptr::from_ref(value).cast(), size_of::<T>() as u32)
            };
            if status == 0 { Ok(()) } else { Err(status) }
        }

        /// 还在放吗（设备拔掉、切换失败时系统会停下它）
        fn running(&self) -> bool {
            let mut running: u32 = 0;
            let mut size = size_of::<u32>() as u32;
            // SAFETY: 单元有效；输出写进本地变量，大小如实给出
            let status = unsafe {
                AudioUnitGetProperty(
                    self.unit,
                    kAudioOutputUnitProperty_IsRunning,
                    kAudioUnitScope_Global,
                    0,
                    NonNull::from(&mut running).cast(),
                    NonNull::from(&mut size),
                )
            };
            status == 0 && running != 0
        }
    }

    impl Drop for Output {
        fn drop(&mut self) {
            // SAFETY: 单元有效；停下、反初始化、释放之后系统不再调用回调，才收回交给回调的引用
            unsafe {
                AudioOutputUnitStop(self.unit);
                AudioUnitUninitialize(self.unit);
                AudioComponentInstanceDispose(self.unit);
                drop(Arc::from_raw(self.refcon));
            }
        }
    }

    /// 声卡要数据时调用，在系统的实时线程上：不能等锁，拿不到就给静音
    unsafe extern "C-unwind" fn render(
        refcon: NonNull<c_void>,
        _flags: NonNull<AudioUnitRenderActionFlags>,
        _time: NonNull<AudioTimeStamp>,
        _bus: u32,
        frames: u32,
        data: *mut AudioBufferList,
    ) -> i32 {
        // SAFETY: refcon 是 Output 持有的 Arc<Shared>，输出单元释放前一直有效；data 由系统给，
        // 交错格式只有一个缓冲区，大小以 mDataByteSize 为准
        unsafe {
            let shared = &*refcon.as_ptr().cast::<Shared>();
            let Some(list) = data.as_mut() else {
                return 0;
            };
            let buffer = &mut list.mBuffers[0];
            let Some(out) = NonNull::new(buffer.mData.cast::<f32>()) else {
                return 0;
            };
            let len = (buffer.mDataByteSize as usize / size_of::<f32>()).min(frames as usize * CHANNELS);
            let out = std::slice::from_raw_parts_mut(out.as_ptr(), len);
            match shared.buffer.try_lock() {
                Ok(mut jitter) => jitter.pull(out),
                Err(_) => out.fill(0.0),
            }
        }
        0
    }

    struct State {
        decoder: OpusDecoder,
        output: Option<Output>,
        last_try: Option<Instant>,
        silence: Vec<f32>,
        stats: AudioStats,
        /// 测试里不开声卡
        with_output: bool,
    }

    /// 解码加播放。`push` 在协议层的声音线程上调；丢掉时停止播放
    pub struct AudioPlayer {
        shared: Arc<Shared>,
        state: Mutex<State>,
    }

    impl AudioPlayer {
        /// `samples_per_frame`：每包多少个采样（每声道），由协议层给
        pub fn new(samples_per_frame: u32) -> Result<Self, AudioError> {
            Self::build(samples_per_frame, true)
        }

        pub(crate) fn build(samples_per_frame: u32, with_output: bool) -> Result<Self, AudioError> {
            let decoder = OpusDecoder::new(samples_per_frame)?;
            let shared = Arc::new(Shared { buffer: Mutex::new(JitterBuffer::new(ms_to_frames(TARGET_MS), ms_to_frames(MAX_MS))) });
            let player = Self {
                shared,
                state: Mutex::new(State {
                    decoder,
                    output: None,
                    last_try: None,
                    silence: vec![0.0; samples_per_frame as usize * CHANNELS],
                    stats: AudioStats::default(),
                    with_output,
                }),
            };
            player.lock().ensure_output(&player.shared);
            Ok(player)
        }

        fn lock(&self) -> MutexGuard<'_, State> {
            self.state.lock().unwrap_or_else(PoisonError::into_inner)
        }

        /// 收到一包；`None` 表示协议层判定这一包丢了（补一包长的静音）
        pub fn push(&self, packet: Option<&[u8]>) {
            let mut state = self.lock();
            let state = &mut *state;
            state.stats.packets += 1;
            let samples = match packet {
                None => {
                    state.stats.lost += 1;
                    &state.silence[..]
                }
                Some(packet) => match state.decoder.decode(packet) {
                    Ok(samples) => samples,
                    Err(e) => {
                        // 包的内容不进日志
                        log::debug!("串流声音：{e}");
                        state.stats.decode_errors += 1;
                        &state.silence[..]
                    }
                },
            };
            self.shared.buffer().push(samples);
            state.ensure_output(&self.shared);
        }

        pub fn stats(&self) -> AudioStats {
            let state = self.lock();
            let buffer = self.shared.buffer();
            let per_ms = f64::from(SAMPLE_RATE) / 1000.0;
            AudioStats {
                buffered_ms: buffer.buffered_frames() as f64 / per_ms,
                underruns: buffer.underruns,
                dropped_ms: buffer.dropped_frames as f64 / per_ms,
                playing: state.output.as_ref().is_some_and(Output::running),
                ..state.stats
            }
        }
    }

    impl State {
        /// 没在放就（隔一阵）重开输出：开头、没有输出设备、设备没了
        fn ensure_output(&mut self, shared: &Arc<Shared>) {
            if !self.with_output || self.last_try.is_some_and(|at| at.elapsed() < RETRY) {
                return;
            }
            self.last_try = Some(Instant::now());
            if self.output.as_ref().is_some_and(Output::running) {
                return;
            }
            self.output = None;
            match Output::start(shared) {
                Ok(output) => self.output = Some(output),
                Err(e) => log::info!("串流声音暂时无法播放，稍后重试：{e}"),
            }
        }
    }

    impl Drop for AudioPlayer {
        fn drop(&mut self) {
            // 先停输出（收回回调里的引用），再放掉解码器
            self.lock().output = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp(frames: usize, start: f32) -> Vec<f32> {
        (0..frames).flat_map(|i| [start + i as f32, -(start + i as f32)]).collect()
    }

    #[test]
    fn waits_for_target_then_plays_in_order() {
        let mut jb = JitterBuffer::new(100, 400);
        let mut out = vec![1.0; 40];
        jb.push(&ramp(60, 0.0));
        jb.pull(&mut out);
        // 还没攒够 100 帧：静音，什么都不取走
        assert!(out.iter().all(|&s| s == 0.0));
        assert_eq!(jb.buffered_frames(), 60);
        jb.push(&ramp(60, 60.0));
        jb.pull(&mut out);
        assert_eq!(&out[..6], &[0.0, -0.0, 1.0, -1.0, 2.0, -2.0]);
        assert_eq!(jb.buffered_frames(), 100);
        // 开始放以后，低于目标量也照常放
        for _ in 0..4 {
            jb.pull(&mut out);
        }
        assert_eq!(out[0], 80.0);
        assert_eq!(jb.buffered_frames(), 20);
        assert_eq!(jb.underruns, 0);
    }

    #[test]
    fn underrun_fills_silence_and_rebuffers() {
        let mut jb = JitterBuffer::new(10, 100);
        jb.push(&ramp(15, 1.0));
        let mut out = vec![9.0; 40];
        jb.pull(&mut out);
        // 15 帧放完，后 5 帧补静音
        assert_eq!(out[28], 15.0);
        assert!(out[30..].iter().all(|&s| s == 0.0));
        assert_eq!(jb.underruns, 1);
        // 放空后要重新攒够 10 帧
        jb.push(&ramp(5, 1.0));
        jb.pull(&mut out);
        assert!(out.iter().all(|&s| s == 0.0));
        assert_eq!(jb.underruns, 1);
        jb.push(&ramp(5, 6.0));
        jb.pull(&mut out[..4]);
        assert_eq!(&out[..4], &[1.0, -1.0, 2.0, -2.0]);
        // 奇数个采样：多出的那个丢掉，不会错位
        jb.push(&[7.0, 8.0, 9.0]);
        assert_eq!(jb.buffered_frames(), 9);
    }

    #[test]
    fn overflow_drops_back_to_target() {
        let mut jb = JitterBuffer::new(100, 300);
        jb.push(&ramp(250, 0.0));
        assert_eq!(jb.buffered_frames(), 250);
        jb.push(&ramp(100, 250.0));
        // 超过 300：丢最旧的，回到 100，留下的是最新的
        assert_eq!(jb.buffered_frames(), 100);
        assert_eq!(jb.dropped_frames, 250);
        let mut out = vec![0.0; 2];
        jb.pull(&mut out);
        assert_eq!(out[0], 250.0);
    }

    #[test]
    fn slowly_catches_up_when_persistently_high() {
        // 目标 30 毫秒、上限 120 毫秒；对方一直稍快，缓冲停在 60 毫秒左右
        let mut jb = JitterBuffer::new(ms_to_frames(30), ms_to_frames(120));
        jb.push(&vec![0.1; ms_to_frames(60) * CHANNELS]);
        let mut out = vec![0.0; ms_to_frames(5) * CHANNELS];
        for _ in 0..600 {
            // 每 5 毫秒取 5 毫秒、补 5 毫秒：不追的话会一直停在 60 毫秒
            jb.pull(&mut out);
            jb.push(&vec![0.1; ms_to_frames(5) * CHANNELS]);
        }
        // 3 秒后回到目标量（取走 5 毫秒之后正好是目标量，补进来又多 5 毫秒），而且是一点一点丢的（没有放空）
        assert!(jb.buffered_frames() <= ms_to_frames(35), "{}", jb.buffered_frames());
        assert!(jb.dropped_frames > 0);
        assert_eq!(jb.underruns, 0);
    }

    /// 用系统的 Opus 编码器现编测试数据（只在 Mac 上）
    #[cfg(target_os = "macos")]
    mod opus {
        use std::ffi::c_void;
        use std::ptr::{self, NonNull};

        use objc2_audio_toolbox::{
            AudioConverterDispose, AudioConverterFillComplexBuffer, AudioConverterNew, AudioConverterRef,
        };
        use objc2_core_audio_types::{
            AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioStreamPacketDescription,
            kAudioFormatFlagIsFloat, kAudioFormatFlagIsPacked, kAudioFormatLinearPCM, kAudioFormatOpus,
        };

        use super::super::*;

        struct Pcm {
            samples: Vec<f32>,
            at: usize,
        }

        unsafe extern "C-unwind" fn give_pcm(
            _c: AudioConverterRef,
            packets: NonNull<u32>,
            data: NonNull<AudioBufferList>,
            _d: *mut *mut AudioStreamPacketDescription,
            user: *mut c_void,
        ) -> i32 {
            // SAFETY: user 是 Pcm 的地址；其余指针按文档可写
            unsafe {
                let pcm = &mut *user.cast::<Pcm>();
                let left = (pcm.samples.len() - pcm.at) / CHANNELS;
                let n = (*packets.as_ptr() as usize).min(left);
                let list = &mut *data.as_ptr();
                list.mBuffers[0] = AudioBuffer {
                    mNumberChannels: 2,
                    mDataByteSize: (n * 8) as u32,
                    mData: pcm.samples.as_mut_ptr().add(pcm.at).cast(),
                };
                pcm.at += n * CHANNELS;
                *packets.as_ptr() = n as u32;
            }
            0
        }

        /// 左 440 Hz、右 660 Hz 的正弦波编成 Opus 包
        fn encode(frames_per_packet: u32, seconds: f32) -> Vec<Vec<u8>> {
            let n = (seconds * SAMPLE_RATE as f32) as usize;
            let samples = (0..n)
                .flat_map(|i| {
                    let t = i as f32 / SAMPLE_RATE as f32;
                    [0.3 * (std::f32::consts::TAU * 440.0 * t).sin(), 0.3 * (std::f32::consts::TAU * 660.0 * t).sin()]
                })
                .collect();
            let pcm_format = AudioStreamBasicDescription {
                mSampleRate: 48000.0,
                mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
                mBytesPerPacket: 8,
                mFramesPerPacket: 1,
                mBytesPerFrame: 8,
                mChannelsPerFrame: 2,
                mBitsPerChannel: 32,
                mReserved: 0,
            };
            let opus = AudioStreamBasicDescription {
                mSampleRate: 48000.0,
                mFormatID: kAudioFormatOpus,
                mFormatFlags: 0,
                mBytesPerPacket: 0,
                mFramesPerPacket: frames_per_packet,
                mBytesPerFrame: 0,
                mChannelsPerFrame: 2,
                mBitsPerChannel: 0,
                mReserved: 0,
            };
            let mut encoder: AudioConverterRef = ptr::null_mut();
            // SAFETY: 指针都指向本地变量
            let status = unsafe {
                AudioConverterNew(NonNull::from(&pcm_format), NonNull::from(&opus), NonNull::from(&mut encoder))
            };
            assert_eq!(status, 0, "系统的 Opus 编码器");
            let mut pcm = Pcm { samples, at: 0 };
            let mut packets = Vec::new();
            loop {
                let mut out = vec![0u8; 4000];
                let mut list = AudioBufferList {
                    mNumberBuffers: 1,
                    mBuffers: [AudioBuffer { mNumberChannels: 2, mDataByteSize: 4000, mData: out.as_mut_ptr().cast() }],
                };
                let mut count = 1u32;
                let mut desc = AudioStreamPacketDescription { mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: 0 };
                // SAFETY: 编码器有效，各指针指向本地变量
                unsafe {
                    AudioConverterFillComplexBuffer(
                        encoder,
                        Some(give_pcm),
                        ptr::from_mut(&mut pcm).cast(),
                        NonNull::from(&mut count),
                        NonNull::from(&mut list),
                        &mut desc,
                    )
                };
                if count == 0 {
                    break;
                }
                let start = desc.mStartOffset as usize;
                packets.push(out[start..start + desc.mDataByteSize as usize].to_vec());
            }
            // SAFETY: 编码器有效
            unsafe { AudioConverterDispose(encoder) };
            packets
        }

        /// 过零次数换算的频率
        fn frequency(samples: &[f32]) -> f32 {
            let crossings = samples.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
            crossings as f32 / (samples.len() as f32 / SAMPLE_RATE as f32)
        }

        #[test]
        fn decodes_opus_from_the_system_encoder() {
            for frames in [240u32, 480, 960] {
                let packets = encode(frames, 0.5);
                assert!(packets.len() >= 20);
                let mut decoder = OpusDecoder::new(frames).unwrap();
                let mut left: Vec<f32> = Vec::new();
                let mut right: Vec<f32> = Vec::new();
                for packet in &packets {
                    let samples = decoder.decode(packet).unwrap();
                    assert!(samples.len() <= frames as usize * CHANNELS);
                    left.extend(samples.iter().step_by(2));
                    right.extend(samples.iter().skip(1).step_by(2));
                }
                // 解出来的长度约等于 0.5 秒（开头少一小段），声道没串
                assert!(left.len() > 22_000, "{frames}: {}", left.len());
                // 量中间一段：末尾一包编码时补了静音
                let middle = left.len() / 4..left.len() * 3 / 4;
                let (l, r) = (frequency(&left[middle.clone()]), frequency(&right[middle]));
                assert!((l - 440.0).abs() < 15.0 && (r - 660.0).abs() < 15.0, "{frames}: {l} Hz / {r} Hz");
            }
        }

        #[test]
        fn bad_packets_do_not_crash() {
            let packets = encode(240, 0.2);
            let mut decoder = OpusDecoder::new(240).unwrap();
            let cases: Vec<Vec<u8>> = vec![
                Vec::new(),
                vec![0xff; 50],
                vec![0; 1],
                vec![0xfc; MAX_PACKET_BYTES + 1],
                (0..=255u8).cycle().take(1500).collect(),
                packets[3][..packets[3].len() / 2].to_vec(),
            ];
            for case in &cases {
                // 可以报错，也可以解出一段（截断的包），但不能崩，也不能写出缓冲区
                if let Ok(samples) = decoder.decode(case) {
                    assert!(samples.len() <= MAX_PACKET_FRAMES * CHANNELS);
                }
            }
            assert!(decoder.decode(&[]).is_err());
            assert!(decoder.decode(&vec![0; MAX_PACKET_BYTES + 1]).is_err());
            // 每个字节翻一次
            for at in 0..packets[5].len() {
                let mut bad = packets[5].clone();
                bad[at] ^= 0x5a;
                let _ = decoder.decode(&bad);
            }
            // 之后好包照样能解
            let mut decoded = 0;
            for packet in &packets[6..] {
                decoded += decoder.decode(packet).unwrap().len();
            }
            assert!(decoded > 0);
            assert!(OpusDecoder::new(7).is_err());
        }

        #[test]
        fn player_buffers_and_counts_without_a_sound_card() {
            let packets = encode(240, 0.2);
            let player = AudioPlayer::build(240, false).unwrap();
            for packet in &packets {
                player.push(Some(packet));
            }
            player.push(None);
            player.push(Some(&[]));
            let stats = player.stats();
            assert_eq!((stats.packets, stats.lost, stats.decode_errors), (packets.len() as u64 + 2, 1, 1));
            // 0.2 秒 + 两包静音，超过上限 120 毫秒时丢回目标量 30 毫秒；没开声卡
            assert!(stats.buffered_ms <= f64::from(MAX_MS), "{stats:?}");
            assert!(stats.dropped_ms > 0.0);
            assert!(!stats.playing);
        }

        /// 真开系统的默认输出，只放静音（听不到）：开、关不崩；没有输出设备的机器上 playing 为 false
        #[test]
        fn player_opens_and_closes_the_default_output() {
            let player = AudioPlayer::new(240).unwrap();
            for _ in 0..10 {
                player.push(None);
            }
            std::thread::sleep(std::time::Duration::from_millis(80));
            let stats = player.stats();
            assert_eq!(stats.lost, 10);
            drop(player);
        }
    }
}
