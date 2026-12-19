//! 控制端 → 被控端的摄像头。复用 Video(0) **反方向**的帧流和密钥，不挤占输入、剪贴板、
//! 麦克风的队列。一张 JPEG 一条流，无帧间依赖；发送端和接收端各只留最新一张。

use std::time::Duration;

use airhand_proto::SessionLane;
use airhand_proto::handshake::SEAL_OVERHEAD;
use airhand_proto::session::{CameraState, MAX_CAMERA_JPEG};
use bytes::Bytes;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::timeout;

use crate::lanes::{LaneStreams, open_lane};
use crate::paths::Paths;
use crate::secure::{Opener, Sealer, counter_of};

const IN_FLIGHT: usize = 4;
const MAX_AGE: Duration = Duration::from_millis(350);
const GENERATION: usize = 4;

#[derive(Default)]
struct Source {
    requested: u32,
    streaming: bool,
    jpeg: Option<Bytes>,
}

#[derive(Clone)]
pub(crate) struct Feed(watch::Sender<Source>);

impl Feed {
    pub fn new() -> Self {
        Self(watch::Sender::new(Source::default()))
    }

    pub fn request(&self, generation: u32) {
        self.0.send_replace(Source {
            requested: generation,
            ..Source::default()
        });
    }

    pub fn status(&self, generation: u32, state: CameraState) {
        self.0.send_if_modified(|s| {
            if generation == 0 || s.requested != generation {
                return false;
            }
            s.streaming = state == CameraState::Streaming;
            s.jpeg = None;
            true
        });
    }

    pub fn push(&self, generation: u32, jpeg: Bytes) {
        if jpeg.len() > MAX_CAMERA_JPEG
            || !jpeg.starts_with(&[0xff, 0xd8])
            || !jpeg.ends_with(&[0xff, 0xd9])
        {
            return;
        }
        self.0.send_if_modified(|s| {
            if !s.streaming || generation != s.requested {
                return false;
            }
            s.jpeg = Some(jpeg);
            true
        });
    }

    pub async fn send(&self, sid: u64, paths: Paths, mut sealer: Sealer) {
        let mut rx = self.0.subscribe();
        let mut writing = JoinSet::new();
        loop {
            tokio::select! {
                _ = writing.join_next(), if !writing.is_empty() => continue,
                _ = rx.changed() => {}
            }
            let (generation, jpeg) = {
                let s = rx.borrow_and_update();
                (s.requested, s.jpeg.clone())
            };
            let Some(jpeg) = jpeg else {
                writing.abort_all();
                continue;
            };
            if writing.len() >= IN_FLIGHT {
                continue;
            }
            let mut packet = Vec::with_capacity(4 + GENERATION + jpeg.len() + SEAL_OVERHEAD);
            packet.extend_from_slice(&[0; 4]); // seal_frame 回填长度
            packet.extend_from_slice(&generation.to_le_bytes());
            packet.extend_from_slice(&jpeg);
            if sealer.seal_frame(&mut packet).is_err() {
                continue;
            }
            let conn = paths.media().unwrap_or_else(|| paths.relay().clone());
            writing.spawn(async move {
                let deadline = tokio::time::Instant::now() + MAX_AGE;
                let Ok(Ok(mut stream)) =
                    tokio::time::timeout_at(deadline, open_lane(&conn, sid, SessionLane::Video(0)))
                        .await
                else {
                    return;
                };
                let write = async {
                    stream.write_chunk(Bytes::from(packet)).await.ok()?;
                    stream.finish().ok()?;
                    stream.stopped().await.ok()
                };
                if !matches!(tokio::time::timeout_at(deadline, write).await, Ok(Some(_))) {
                    let _ = stream.reset(0u32.into());
                }
            });
        }
    }
}

pub(crate) type Frame = (u32, Bytes);

/// 先验密再更新进度。比已交付帧更老的，即使尚未超过防重放窗口也不能再播放。
fn open(opener: &mut Opener, mut sealed: Vec<u8>) -> Option<Frame> {
    if counter_of(&sealed)? < opener.expected() {
        return None;
    }
    opener.open(&mut sealed).ok()?;
    let generation = u32::from_le_bytes(sealed.get(..GENERATION)?.try_into().ok()?);
    (generation != 0 && sealed.len() > GENERATION)
        .then(|| (generation, Bytes::from(sealed).slice(GENERATION..)))
}

pub(crate) async fn receive(
    mut streams: LaneStreams,
    mut opener: Opener,
    out: watch::Sender<Option<Frame>>,
) {
    let mut reading = JoinSet::new();
    let max = GENERATION + MAX_CAMERA_JPEG + SEAL_OVERHEAD;
    loop {
        tokio::select! {
            biased;
            result = reading.join_next(), if !reading.is_empty() => {
                if let Some(Ok(Ok(Ok(Some(sealed))))) = result
                    && let Some(frame) = open(&mut opener, sealed)
                {
                    out.send_replace(Some(frame));
                }
            }
            lane = streams.recv() => {
                let Some(mut lane) = lane else { return };
                if reading.len() < IN_FLIGHT * 2 {
                    reading.spawn(async move {
                        timeout(MAX_AGE, crate::wire::read_packet(&mut lane.recv, max)).await
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_requested_images_are_sent() {
        let feed = Feed::new();
        let jpeg = Bytes::from_static(&[255, 216, 1, 255, 217]);
        feed.status(1, CameraState::Streaming);
        feed.request(2);
        feed.status(1, CameraState::Streaming);
        feed.push(2, jpeg.clone());
        assert!(feed.0.borrow().jpeg.is_none());
        feed.status(2, CameraState::Streaming);
        feed.push(1, jpeg.clone());
        feed.push(2, Bytes::from_static(b"not a JPEG"));
        assert!(feed.0.borrow().jpeg.is_none());
        feed.push(2, jpeg.clone());
        assert_eq!(feed.0.borrow().jpeg.as_ref(), Some(&jpeg));
        feed.request(0);
        feed.push(2, jpeg);
        assert!(feed.0.borrow().jpeg.is_none());
    }

    #[test]
    fn reordered_replayed_or_tampered_images_never_replace_the_latest() {
        let (mut sealer, mut opener) = crate::secure::test_lane(false);
        let old = sealer.seal(&[3, 0, 0, 0, 4]).unwrap();
        let new = sealer.seal(&[3, 0, 0, 0, 5]).unwrap();
        let mut bad = new.clone();
        bad[0] ^= 1;
        assert!(open(&mut opener, bad).is_none());
        assert_eq!(
            open(&mut opener, new.clone()),
            Some((3, Bytes::from_static(&[5])))
        );
        assert!(open(&mut opener, old).is_none());
        assert!(open(&mut opener, new).is_none());
    }
}
