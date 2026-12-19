//! 画面：从整幅图里切出变了的矩形发给宿主，以及发不动时的回压。
//!
//! 宿主（桌面端经 Tauri Channel、网页端经 postMessage）每画完一块就回执字节数。已发未回执的超过
//! [`BACKLOG_LIMIT`] 就先不发，只记下脏区的并集；回执让积压降下来后，按当时的整幅图补发并集那一块。
//! 补发的是最新内容，所以中间丢掉的那些块不影响最终画面，网慢时内存也不会一直涨。
//! 会话搬到别的窗口时，旧窗口没画的块不会再有回执：在途和脏区一并作废，给新窗口发一幅整图（[`Frames::refresh`]）。

/// 已发未回执的画面字节数上限
pub(crate) const BACKLOG_LIMIT: usize = 16 * 1024 * 1024;

/// 一批里脏区拼接之后还多于这么多块，就合成一个外接矩形：块太碎时每块的消息开销比多发的像素还贵
const MERGE_ABOVE: usize = 16;

/// 画面上的一块，`w`、`h` 是宽高（不含右下边）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

impl Rect {
    /// IronRDP 给的矩形含右下边；右下在左上之前时是空矩形
    pub fn inclusive(left: u16, top: u16, right: u16, bottom: u16) -> Self {
        let span = |from: u16, to: u16| {
            if to < from { 0 } else { u16::try_from(u32::from(to) - u32::from(from) + 1).unwrap_or(u16::MAX) }
        };
        Self { x: left, y: top, w: span(left, right), h: span(top, bottom) }
    }

    fn right(&self) -> u32 {
        u32::from(self.x) + u32::from(self.w)
    }

    fn bottom(&self) -> u32 {
        u32::from(self.y) + u32::from(self.h)
    }

    fn bytes(&self) -> usize {
        usize::from(self.w) * usize::from(self.h) * 4
    }

    /// 裁到 `width × height` 的画面以内；裁完是空的返回 None
    fn clip(&self, width: u16, height: u16) -> Option<Self> {
        let right = self.right().min(u32::from(width));
        let bottom = self.bottom().min(u32::from(height));
        if u32::from(self.x) >= right || u32::from(self.y) >= bottom {
            return None;
        }
        // 裁过之后宽高都不超过画面大小，放得进 u16
        Some(Self {
            x: self.x,
            y: self.y,
            w: (right - u32::from(self.x)) as u16,
            h: (bottom - u32::from(self.y)) as u16,
        })
    }

    /// 外接矩形。两个都在画面以内（已裁过），右下边不会超过 u16
    fn union(&self, other: &Self) -> Self {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        let right = self.right().max(other.right());
        let bottom = self.bottom().max(other.bottom());
        Self {
            x,
            y,
            w: u16::try_from(right - u32::from(x)).unwrap_or(u16::MAX),
            h: u16::try_from(bottom - u32::from(y)).unwrap_or(u16::MAX),
        }
    }
}

/// 从整幅 RGBA 图（每行 `width * 4` 字节，无填充）里切一块，越界部分裁掉；裁完没东西时为 None。
/// alpha 一律补成不透明：解码器有的地方不写 alpha，刚建好的整幅图 alpha 全是 0
pub(crate) fn crop(image: &[u8], width: u16, height: u16, rect: Rect) -> Option<(Rect, Vec<u8>)> {
    let rect = rect.clip(width, height)?;
    let stride = usize::from(width) * 4;
    let row = usize::from(rect.w) * 4;
    let mut out = Vec::with_capacity(rect.bytes());
    for y in usize::from(rect.y)..usize::from(rect.y) + usize::from(rect.h) {
        let start = y * stride + usize::from(rect.x) * 4;
        // 整幅图比宽高说的短（不该发生）时宁可不发，也不越界
        out.extend_from_slice(image.get(start..start + row)?);
    }
    for alpha in out.iter_mut().skip(3).step_by(4) {
        *alpha = 0xFF;
    }
    Some((rect, out))
}

/// 把挨着的块拼成大块，盖住的面积不变。图形通道按 64 × 64 的小块报，一个窗口就有上百块：
/// 先把同一行里左右相接的连起来，再把上下相接、左右对齐的摞起来
fn join(mut rects: Vec<Rect>) -> Vec<Rect> {
    rects.sort_unstable_by_key(|r| (r.y, r.h, r.x));
    rects.dedup_by(|next, prev| {
        let joined = next.y == prev.y && next.h == prev.h && u32::from(next.x) <= prev.right();
        if joined {
            *prev = prev.union(next);
        }
        joined
    });
    rects.sort_unstable_by_key(|r| (r.x, r.w, r.y));
    rects.dedup_by(|next, prev| {
        let joined = next.x == prev.x && next.w == prev.w && u32::from(next.y) <= prev.bottom();
        if joined {
            *prev = prev.union(next);
        }
        joined
    });
    rects
}

/// 回压的账
#[derive(Debug, Default)]
pub(crate) struct Frames {
    in_flight: usize,
    held: Option<Rect>,
}

impl Frames {
    /// 一批画面更新处理完后调用，`dirty` 是这批的脏区，返回现在要发的块
    pub fn flush(&mut self, image: &[u8], width: u16, height: u16, dirty: &[Rect]) -> Vec<(Rect, Vec<u8>)> {
        let mut rects: Vec<Rect> = Vec::new();
        for rect in dirty.iter().filter_map(|r| r.clip(width, height)) {
            if !rects.contains(&rect) {
                rects.push(rect);
            }
        }
        let mut rects = join(rects);
        if rects.len() > MERGE_ABOVE {
            let merged = rects.iter().skip(1).fold(rects[0], |acc, r| acc.union(r));
            rects = vec![merged];
        }
        let mut out = Vec::new();
        for rect in rects {
            // 已经在攒了就接着攒，攒着的那块回执后按最新画面一起补发
            if self.held.is_none() && self.fits(rect.bytes()) {
                if let Some(frame) = crop(image, width, height, rect) {
                    self.in_flight += frame.1.len();
                    out.push(frame);
                }
            } else {
                self.held = Some(self.held.map_or(rect, |held| held.union(&rect)));
            }
        }
        out
    }

    /// 宿主回执了 `bytes` 字节（RGBA 部分）。积压降到能发时补发攒着的那块
    pub fn ack(&mut self, bytes: usize, image: &[u8], width: u16, height: u16) -> Option<(Rect, Vec<u8>)> {
        self.in_flight = self.in_flight.saturating_sub(bytes);
        let held = self.held?;
        if !self.fits(held.bytes()) {
            return None;
        }
        self.held = None;
        let frame = crop(image, width, height, held)?;
        self.in_flight += frame.1.len();
        Some(frame)
    }

    /// 分辨率变了：攒着的脏区作废，接下来会发整幅
    pub fn resized(&mut self) {
        self.held = None;
    }

    /// 换了接收画面的宿主（会话搬到别的窗口）：发出去还没回执的不会再有回执，攒着的脏区也不用补了，
    /// 一律作废，返回整幅。在途从这一幅的字节数重新算
    pub fn refresh(&mut self, image: &[u8], width: u16, height: u16) -> Option<(Rect, Vec<u8>)> {
        self.held = None;
        self.in_flight = 0;
        let frame = crop(image, width, height, Rect { x: 0, y: 0, w: width, h: height })?;
        self.in_flight = frame.1.len();
        Some(frame)
    }

    /// 这么大的一块现在能不能发：没有积压时再大也发（4K 整幅就超过上限），否则不能超过上限
    fn fits(&self, bytes: usize) -> bool {
        self.in_flight == 0 || self.in_flight + bytes <= BACKLOG_LIMIT
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个像素是 (x, y, x+y, 0)，alpha 故意是 0
    fn image(width: u16, height: u16) -> Vec<u8> {
        let mut data = Vec::with_capacity(usize::from(width) * usize::from(height) * 4);
        for y in 0..height {
            for x in 0..width {
                data.extend_from_slice(&[x as u8, y as u8, (x + y) as u8, 0]);
            }
        }
        data
    }

    fn rect(x: u16, y: u16, w: u16, h: u16) -> Rect {
        Rect { x, y, w, h }
    }

    #[test]
    fn inclusive_rect_converts_to_width_height() {
        assert_eq!(Rect::inclusive(1, 2, 3, 4), rect(1, 2, 3, 3));
        assert_eq!(Rect::inclusive(0, 0, u16::MAX, 0), rect(0, 0, u16::MAX, 1));
        let empty = Rect::inclusive(5, 5, 4, 4);
        assert!(crop(&image(8, 8), 8, 8, empty).is_none());
    }

    #[test]
    fn crop_follows_row_stride_and_makes_alpha_opaque() {
        let img = image(4, 3);
        let (r, rgba) = crop(&img, 4, 3, rect(1, 1, 2, 2)).unwrap();
        assert_eq!(r, rect(1, 1, 2, 2));
        assert_eq!(rgba, vec![1, 1, 2, 255, 2, 1, 3, 255, 1, 2, 3, 255, 2, 2, 4, 255]);
    }

    #[test]
    fn crop_clips_out_of_bounds() {
        let img = image(4, 3);
        let (r, rgba) = crop(&img, 4, 3, rect(3, 2, 5, 5)).unwrap();
        assert_eq!(r, rect(3, 2, 1, 1));
        assert_eq!(rgba, vec![3, 2, 5, 255]);
        assert!(crop(&img, 4, 3, rect(4, 0, 1, 1)).is_none());
        assert!(crop(&img, 4, 3, rect(0, 3, 1, 1)).is_none());
        assert!(crop(&img, 4, 3, rect(1, 1, 0, 2)).is_none());
        // 宽高加起来超过 u16 也不能溢出
        let (r, _) = crop(&img, 4, 3, rect(2, 0, u16::MAX, u16::MAX)).unwrap();
        assert_eq!(r, rect(2, 0, 2, 3));
    }

    #[test]
    fn many_small_rects_merge_into_bounding_box() {
        let img = image(64, 64);
        let mut frames = Frames::default();
        let dirty: Vec<Rect> = (0..20).map(|i| rect(i * 2, i, 1, 1)).collect();
        let out = frames.flush(&img, 64, 64, &dirty);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, rect(0, 0, 39, 20));

        let out = frames.flush(&img, 64, 64, &[rect(0, 0, 2, 2), rect(10, 10, 2, 2), rect(0, 0, 2, 2)]);
        assert_eq!(out.iter().map(|f| f.0).collect::<Vec<_>>(), vec![rect(0, 0, 2, 2), rect(10, 10, 2, 2)]);
    }

    /// 图形通道按小块报：一个窗口的几百块拼成一块，远处的另一处单独一块，不合成整屏
    #[test]
    fn adjacent_tiles_join_without_covering_the_gap() {
        let (w, h) = (1024u16, 1024u16);
        let img = image(w, h);
        let mut dirty: Vec<Rect> =
            (0..8).flat_map(|row| (0..8).map(move |col| rect(col * 64, row * 64, 64, 64))).collect();
        dirty.push(rect(960, 960, 64, 64));
        dirty.reverse();
        let out = Frames::default().flush(&img, w, h, &dirty);
        let mut rects: Vec<Rect> = out.iter().map(|f| f.0).collect();
        rects.sort_by_key(|r| r.x);
        assert_eq!(rects, vec![rect(0, 0, 512, 512), rect(960, 960, 64, 64)]);
        // 隔着一个像素就不算相接
        assert_eq!(join(vec![rect(0, 0, 2, 2), rect(3, 0, 2, 2)]).len(), 2);
        assert_eq!(join(vec![rect(0, 0, 2, 2), rect(0, 3, 2, 2)]).len(), 2);
    }

    #[test]
    fn backpressure_holds_union_until_ack() {
        let (w, h) = (1024u16, 1024u16);
        let full = usize::from(w) * usize::from(h) * 4; // 4 MiB
        let img = image(w, h);
        let mut frames = Frames::default();
        for _ in 0..4 {
            assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, w, h)]).len(), 1);
        }
        // 已经 16 MiB 没回执：再来的都不发，记并集
        assert!(frames.flush(&img, w, h, &[rect(0, 0, 10, 10)]).is_empty());
        assert!(frames.flush(&img, w, h, &[rect(500, 500, 10, 10)]).is_empty());
        // 回执一幅，降到 12 MiB，并集那块（约 1 MiB）补发
        let (r, rgba) = frames.ack(full, &img, w, h).unwrap();
        assert_eq!(r, rect(0, 0, 510, 510));
        assert_eq!(rgba, crop(&img, w, h, r).unwrap().1);
        // 攒着的发完了，再回执不会凭空多出一块
        assert!(frames.ack(full, &img, w, h).is_none());
        // 积压降下来后照常发
        assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, 10, 10)]).len(), 1);
    }

    #[test]
    fn single_frame_above_limit_still_goes_out_when_nothing_in_flight() {
        let (w, h) = (4096u16, 1100u16); // 约 17 MiB，比上限大
        let img = vec![0u8; usize::from(w) * usize::from(h) * 4];
        let mut frames = Frames::default();
        assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, w, h)]).len(), 1);
        assert!(frames.flush(&img, w, h, &[rect(0, 0, 1, 1)]).is_empty());
        // 回执多于未回执的也不会下溢
        assert_eq!(frames.ack(usize::MAX, &img, w, h).map(|f| f.0), Some(rect(0, 0, 1, 1)));
    }

    #[test]
    fn refresh_resets_backpressure_and_returns_full_frame() {
        let (w, h) = (1024u16, 1024u16);
        let full = usize::from(w) * usize::from(h) * 4; // 4 MiB
        let img = image(w, h);
        // 在途压到上限，再来的一块攒成脏区
        let stuck = || {
            let mut frames = Frames::default();
            for _ in 0..4 {
                assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, w, h)]).len(), 1);
            }
            assert!(frames.flush(&img, w, h, &[rect(0, 0, 10, 10)]).is_empty());
            frames
        };

        let mut frames = stuck();
        let (r, rgba) = frames.refresh(&img, w, h).unwrap();
        assert_eq!(r, rect(0, 0, w, h));
        assert_eq!(rgba.len(), full);
        assert_eq!(rgba, crop(&img, w, h, r).unwrap().1);
        // 攒着的脏区作废：按整幅回执后不再补发
        assert!(frames.ack(full, &img, w, h).is_none());
        // 回压从零算：又能连发四幅，第五块才压住
        for _ in 0..4 {
            assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, w, h)]).len(), 1);
        }
        assert!(frames.flush(&img, w, h, &[rect(0, 0, 1, 1)]).is_empty());

        // 在途从整幅这一幅算起：再发三幅正好到上限，之后哪怕一个像素也得等
        let mut frames = stuck();
        assert!(frames.refresh(&img, w, h).is_some());
        for _ in 0..3 {
            assert_eq!(frames.flush(&img, w, h, &[rect(0, 0, w, h)]).len(), 1);
        }
        assert!(frames.flush(&img, w, h, &[rect(0, 0, 1, 1)]).is_empty());
    }

    #[test]
    fn resize_drops_held_region() {
        let (w, h) = (1024u16, 1024u16);
        let img = image(w, h);
        let mut frames = Frames::default();
        for _ in 0..4 {
            frames.flush(&img, w, h, &[rect(0, 0, w, h)]);
        }
        assert!(frames.flush(&img, w, h, &[rect(0, 0, 10, 10)]).is_empty());
        frames.resized();
        assert!(frames.ack(usize::MAX, &img, w, h).is_none());
    }
}
