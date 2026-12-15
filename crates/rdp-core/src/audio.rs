//! 声音通道：只收 PCM（44.1 kHz、16 位、双声道）和 IMA ADPCM，ADPCM 在这里解成 PCM 交给宿主播放。
//!
//! 不开 AAC、Opus（要另带解码库）。Wave 确认（带时间戳）由 IronRDP 的通道在 [`Player::wave`] 返回后自动回给服务器。
//! 静态通道 RDPSND 和动态通道 AUDIO_PLAYBACK_DVC 各一个 [`Player`]，共用一个 [`Queue`]，会话循环取走后发事件。

use std::borrow::Cow;
use std::sync::{Arc, Mutex};

use ironrdp_rdpsnd::client::RdpsndClientHandler;
use ironrdp_rdpsnd::codec::AudioDecoder;
use ironrdp_rdpsnd::pdu::{AudioFormat, PitchPdu, VolumePdu, WaveFormat};

/// PCM 44.1 kHz、16 位、双声道
const PCM_44K_STEREO: AudioFormat = AudioFormat {
    format: WaveFormat::PCM,
    n_channels: 2,
    n_samples_per_sec: 44100,
    n_avg_bytes_per_sec: 44100 * 4,
    n_block_align: 4,
    bits_per_sample: 16,
    data: None,
};

fn is_pcm_44k_stereo(f: &AudioFormat) -> bool {
    f.format == WaveFormat::PCM && f.n_channels == 2 && f.n_samples_per_sec == 44100 && f.bits_per_sample == 16
}

/// 解好的一段声音
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Chunk {
    pub rate: u32,
    pub channels: u8,
    /// 交错排列的 16 位样本（双声道时左右左右）
    pub pcm: Vec<i16>,
}

/// 两个声音通道和会话循环之间的队列
pub(crate) type Queue = Arc<Mutex<Vec<Chunk>>>;

/// 取走队列里攒的声音
pub(crate) fn drain(queue: &Queue) -> Vec<Chunk> {
    std::mem::take(&mut *queue.lock().unwrap_or_else(|e| e.into_inner()))
}

#[derive(Debug)]
pub(crate) struct Player {
    queue: Queue,
    /// 已经建好的解码器（按格式），ADPCM 的块大小随格式变
    decoders: Vec<(AudioFormat, AudioDecoder)>,
}

impl Player {
    pub fn new(queue: Queue) -> Self {
        Self { queue, decoders: Vec::new() }
    }
}

impl RdpsndClientHandler for Player {
    /// 本机能放的“首选”格式。实际报给服务器的由 [`Self::choose_formats`] 从服务器给的表里挑
    fn get_formats(&self) -> &[AudioFormat] {
        std::slice::from_ref(&PCM_44K_STEREO)
    }

    /// 从服务器给的格式里挑：PCM 44.1 kHz 16 位双声道排第一（局域网音质最好），再是能解的 IMA ADPCM
    /// （省带宽，采样率高、声道多的在前）。顺序就是偏好，服务器按这个表挑
    fn choose_formats(&self, server_formats: &[AudioFormat]) -> Vec<AudioFormat> {
        let mut adpcm: Vec<AudioFormat> = server_formats
            .iter()
            .filter(|f| f.format == WaveFormat::DVI_ADPCM && AudioDecoder::supports(f))
            .cloned()
            .collect();
        adpcm.sort_by_key(|f| std::cmp::Reverse((f.n_samples_per_sec, f.n_channels)));
        let pcm = server_formats.iter().filter(|f| is_pcm_44k_stereo(f)).take(1).cloned();
        pcm.chain(adpcm).collect()
    }

    fn wave(&mut self, format: &AudioFormat, _ts: u32, data: Cow<'_, [u8]>) {
        let Ok(channels) = u8::try_from(format.n_channels) else { return };
        let index = match self.decoders.iter().position(|(f, _)| f == format) {
            Some(index) => index,
            None => {
                // 服务器按协议只会用挑好的格式；解不了的（防一手）就不出声音
                let Ok(decoder) = AudioDecoder::new(format) else { return };
                self.decoders.push((format.clone(), decoder));
                self.decoders.len() - 1
            }
        };
        let mut pcm = Vec::new();
        // 块坏了只丢这一段，已解出的样本也不要，免得播出半截噪声
        if self.decoders[index].1.decode(&data, &mut pcm).is_err() || pcm.is_empty() {
            return;
        }
        let chunk = Chunk { rate: format.n_samples_per_sec, channels, pcm };
        self.queue.lock().unwrap_or_else(|e| e.into_inner()).push(chunk);
    }

    // 音量、音调由宿主的系统音量管，不跟服务器
    fn set_volume(&mut self, _volume: VolumePdu) {}

    fn set_pitch(&mut self, _pitch: PitchPdu) {}

    fn close(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use ironrdp_rdpsnd::codec::ima_adpcm_format;

    fn pcm(rate: u32, channels: u16, bits: u16) -> AudioFormat {
        let block = channels * bits / 8;
        AudioFormat {
            format: WaveFormat::PCM,
            n_channels: channels,
            n_samples_per_sec: rate,
            n_avg_bytes_per_sec: rate * u32::from(block),
            n_block_align: block,
            bits_per_sample: bits,
            data: None,
        }
    }

    #[test]
    fn chooses_only_supported_server_formats_pcm_first() {
        let player = Player::new(Queue::default());
        let oki = AudioFormat { format: WaveFormat::OKI_ADPCM, ..pcm(44100, 2, 4) };
        let server = vec![
            oki,
            ironrdp_rdpsnd::codec::ms_adpcm_format(2, 44100, 2048),
            pcm(22050, 2, 16),
            ima_adpcm_format(1, 22050, 512),
            pcm(44100, 1, 16),
            ima_adpcm_format(2, 44100, 2048),
            pcm(44100, 2, 16),
            AudioFormat { format: WaveFormat::ALAW, ..pcm(8000, 1, 8) },
        ];
        assert_eq!(
            player.choose_formats(&server),
            vec![pcm(44100, 2, 16), ima_adpcm_format(2, 44100, 2048), ima_adpcm_format(1, 22050, 512)]
        );
    }

    // ---- 参考 IMA ADPCM 编码器（照 IMA 推荐算法写），用来生成已知的编码数据 ----

    const STEPS: [i32; 89] = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
        118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876,
        963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
        5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086,
        29794, 32767,
    ];
    const INDEX_ADJUST: [i32; 8] = [-1, -1, -1, -1, 2, 4, 6, 8];

    struct Encoder {
        predicted: i32,
        index: i32,
    }

    impl Encoder {
        /// 编一个样本，返回 4 位码和解码端会还原出的值
        fn encode(&mut self, sample: i16) -> (u8, i16) {
            let mut step = STEPS[self.index as usize];
            let mut diff = i32::from(sample) - self.predicted;
            let mut code = 0u8;
            if diff < 0 {
                code = 8;
                diff = -diff;
            }
            let mut delta = step >> 3;
            if diff >= step {
                code |= 4;
                diff -= step;
                delta += step;
            }
            step >>= 1;
            if diff >= step {
                code |= 2;
                diff -= step;
                delta += step;
            }
            step >>= 1;
            if diff >= step {
                code |= 1;
                delta += step;
            }
            self.predicted = if code & 8 != 0 { self.predicted - delta } else { self.predicted + delta };
            self.predicted = self.predicted.clamp(-32768, 32767);
            self.index = (self.index + INDEX_ADJUST[usize::from(code & 7)]).clamp(0, 88);
            (code, self.predicted as i16)
        }
    }

    /// 按 Windows IMA ADPCM 的块格式编一块：每声道 4 字节块头，之后每声道轮流 4 字节（8 个样本）。
    /// 返回编码数据和解码端应还原出的交错样本
    fn encode_block(channels: &[Vec<i16>]) -> (Vec<u8>, Vec<i16>) {
        let n = channels.len();
        let frames = channels[0].len();
        assert_eq!((frames - 1) % 8, 0);
        let mut encoders: Vec<Encoder> = channels
            .iter()
            .map(|ch| Encoder { predicted: i32::from(ch[0]), index: 20 })
            .collect();
        let mut out = Vec::new();
        let mut expected = vec![0i16; frames * n];
        for (c, enc) in encoders.iter().enumerate() {
            out.extend_from_slice(&channels[c][0].to_le_bytes());
            out.push(enc.index as u8);
            out.push(0);
            expected[c] = channels[c][0];
        }
        for group in 0..(frames - 1) / 8 {
            for (c, enc) in encoders.iter_mut().enumerate() {
                for pair in 0..4 {
                    let f = 1 + group * 8 + pair * 2;
                    let (lo, lo_out) = enc.encode(channels[c][f]);
                    let (hi, hi_out) = enc.encode(channels[c][f + 1]);
                    expected[f * n + c] = lo_out;
                    expected[(f + 1) * n + c] = hi_out;
                    out.push(lo | (hi << 4));
                }
            }
        }
        (out, expected)
    }

    fn sine(frames: usize, period: f64, amplitude: f64) -> Vec<i16> {
        (0..frames).map(|i| ((i as f64 / period * std::f64::consts::TAU).sin() * amplitude) as i16).collect()
    }

    #[test]
    fn decodes_ima_adpcm_stereo_block() {
        let format = ima_adpcm_format(2, 44100, 1024);
        let frames = 1 + (1024 - 8); // 每块 1017 个样本帧
        let left = sine(frames, 100.0, 12000.0);
        let right = sine(frames, 37.0, 6000.0);
        let (block, expected) = encode_block(&[left.clone(), right.clone()]);
        assert_eq!(block.len(), 1024);

        let queue = Queue::default();
        let mut player = Player::new(queue.clone());
        player.wave(&format, 7, Cow::Borrowed(&block[..]));
        let chunks = drain(&queue);
        assert_eq!(chunks.len(), 1);
        assert_eq!((chunks[0].rate, chunks[0].channels), (44100, 2));
        assert_eq!(chunks[0].pcm, expected);
        // 编码有损，但还原出的波形要跟原来的接近（头几个样本步长还在适应，跳过）
        for (i, s) in chunks[0].pcm.iter().enumerate().skip(2 * 32) {
            let original = if i % 2 == 0 { left[i / 2] } else { right[i / 2] };
            assert!((i32::from(*s) - i32::from(original)).abs() < 2000, "样本 {i}: {s} vs {original}");
        }
    }

    #[test]
    fn decodes_ima_adpcm_mono_blocks_in_one_wave() {
        let format = ima_adpcm_format(1, 22050, 256);
        let frames = 1 + (256 - 4) * 2; // 505
        let (mut data, mut expected) = encode_block(&[sine(frames, 50.0, 8000.0)]);
        let (second, expected2) = encode_block(&[sine(frames, 20.0, 3000.0)]);
        data.extend_from_slice(&second);
        expected.extend_from_slice(&expected2);

        let queue = Queue::default();
        let mut player = Player::new(queue.clone());
        player.wave(&format, 0, Cow::Owned(data));
        let chunks = drain(&queue);
        assert_eq!(chunks, vec![Chunk { rate: 22050, channels: 1, pcm: expected }]);
    }

    #[test]
    fn passes_pcm_through_and_drops_undecodable() {
        let queue = Queue::default();
        let mut player = Player::new(queue.clone());
        let data: Vec<u8> = [1i16, -2, 300, -400].iter().flat_map(|s| s.to_le_bytes()).collect();
        player.wave(&pcm(44100, 2, 16), 0, Cow::Borrowed(&data[..]));
        assert_eq!(drain(&queue), vec![Chunk { rate: 44100, channels: 2, pcm: vec![1, -2, 300, -400] }]);

        // 解不了的格式（服务器按协议不会发，防一手）不出声音也不崩
        let oki = AudioFormat { format: WaveFormat::OKI_ADPCM, ..pcm(44100, 2, 4) };
        player.wave(&oki, 0, Cow::Borrowed(&data[..]));
        assert!(drain(&queue).is_empty());
    }
}
