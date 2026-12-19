//! 画面上一块矩形的摘要：经远程桌面安装高性能组件时按下 Win+R 前后各取一次，比一比，确认「运行」窗口真的打开了再输入命令
//! （docs/handbook/pitfalls.md「「运行」窗口出没出现，看画面左下角」）。
//!
//! 摘要是把矩形按 [`CELL`] × [`CELL`] 像素分格、每格 RGB 取平均，前面 4 个字节是列数、行数（u16 小端）。
//! 只在内核里算，不把整块画面交出去：宿主只拿到够比较用的缩略数据。

/// 每格多少像素（边长）
pub const CELL: usize = 2;
/// 一格的平均颜色有一个通道差这么多以上就算变了（真机上量的是逐像素差 24，见 [`changed_percent`]）
pub const CELL_DIFF: u8 = 24;

/// 取整幅 RGBA 画面（`width` × `height`，行间无填充）里 `(x, y, w, h)` 那块的摘要。矩形超出画面的部分裁掉，
/// 裁完是空的就只有 4 个字节的头（0 列 0 行）
pub fn summarize(rgba: &[u8], width: u16, height: u16, x: u16, y: u16, w: u16, h: u16) -> Vec<u8> {
    let (width, height) = (usize::from(width), usize::from(height));
    let x0 = usize::from(x).min(width);
    let y0 = usize::from(y).min(height);
    let x1 = (x0 + usize::from(w)).min(width);
    let y1 = (y0 + usize::from(h)).min(height);
    // 画面数据比宽高声明的短（不该发生）时按空处理，不越界
    let (cols, rows) = if rgba.len() < width * height * 4 { (0, 0) } else { ((x1 - x0) / CELL, (y1 - y0) / CELL) };
    let mut out = Vec::with_capacity(4 + cols * rows * 3);
    out.extend_from_slice(&(cols as u16).to_le_bytes());
    out.extend_from_slice(&(rows as u16).to_le_bytes());
    for row in 0..rows {
        for col in 0..cols {
            let mut sum = [0u32; 3];
            for dy in 0..CELL {
                let line = (y0 + row * CELL + dy) * width;
                for dx in 0..CELL {
                    let at = (line + x0 + col * CELL + dx) * 4;
                    for (s, v) in sum.iter_mut().zip(&rgba[at..at + 3]) {
                        *s += u32::from(*v);
                    }
                }
            }
            let n = (CELL * CELL) as u32;
            out.extend(sum.iter().map(|s| (s / n) as u8));
        }
    }
    out
}

/// 两份摘要里变了的格子占多少（百分比，0～100）。大小不一样（桌面大小变了）或是空的按全变了算
pub fn changed_percent(a: &[u8], b: &[u8]) -> u32 {
    if a.len() != b.len() || a.len() <= 4 || a[..4] != b[..4] {
        return 100;
    }
    let cells = (a.len() - 4) / 3;
    let changed = a[4..]
        .as_chunks::<3>()
        .0
        .iter()
        .zip(b[4..].as_chunks::<3>().0)
        .filter(|(p, q)| p.iter().zip(q.iter()).any(|(x, y)| x.abs_diff(*y) > CELL_DIFF))
        .count();
    (changed * 100 / cells) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canvas(w: usize, h: usize, rgb: [u8; 3]) -> Vec<u8> {
        [rgb[0], rgb[1], rgb[2], 255].repeat(w * h)
    }

    fn paint(img: &mut [u8], width: usize, (x, y, w, h): (usize, usize, usize, usize), rgb: [u8; 3]) {
        for row in y..y + h {
            for col in x..x + w {
                let at = (row * width + col) * 4;
                img[at..at + 3].copy_from_slice(&rgb);
            }
        }
    }

    #[test]
    fn summary_has_header_and_averages() {
        let img = canvas(8, 6, [10, 20, 30]);
        let s = summarize(&img, 8, 6, 2, 2, 4, 4);
        assert_eq!(&s[..4], &[2, 0, 2, 0]);
        assert_eq!(s.len(), 4 + 2 * 2 * 3);
        assert!(s[4..].chunks(3).all(|c| c == [10, 20, 30]));
    }

    #[test]
    fn rectangle_is_clipped_to_the_screen() {
        let img = canvas(8, 6, [0, 0, 0]);
        let s = summarize(&img, 8, 6, 4, 4, 100, 100);
        assert_eq!(&s[..4], &[2, 0, 1, 0]);
        assert_eq!(summarize(&img, 8, 6, 50, 50, 10, 10), vec![0, 0, 0, 0]);
        // 数据比声明的短：按空处理，不越界
        assert_eq!(summarize(&img[..10], 8, 6, 0, 0, 8, 6), vec![0, 0, 0, 0]);
    }

    #[test]
    fn changed_percent_counts_cells() {
        let mut img = canvas(20, 20, [200, 200, 200]);
        let before = summarize(&img, 20, 20, 0, 0, 20, 20);
        assert_eq!(changed_percent(&before, &before), 0);
        // 一块 10 × 10 的“窗口”盖上来：100 格里变了 25 格
        paint(&mut img, 20, (0, 10, 10, 10), [240, 240, 240]);
        let after = summarize(&img, 20, 20, 0, 0, 20, 20);
        assert_eq!(changed_percent(&before, &after), 25);
        // 差得不多（阴影、抗锯齿的轻微变化）不算
        let mut faint = canvas(20, 20, [200, 200, 200]);
        paint(&mut faint, 20, (0, 0, 20, 20), [210, 210, 210]);
        assert_eq!(changed_percent(&before, &summarize(&faint, 20, 20, 0, 0, 20, 20)), 0);
        // 大小不一样、空的：按全变了算
        assert_eq!(changed_percent(&before, &summarize(&img, 20, 20, 0, 0, 10, 10)), 100);
        assert_eq!(changed_percent(&[0, 0, 0, 0], &[0, 0, 0, 0]), 100);
    }
}
