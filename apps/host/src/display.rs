//! 连接期间临时改显示分辨率和缩放（控制通道的 `SetMode`、`SetScale`，见 hp-control），断开后还原。
//! 在会话进程里做（系统身份、在控制台会话的输入桌面上）。
//!
//! - **分辨率**：只在显示器支持的模式里选（`EnumDisplaySettingsEx` 列出的，32 位色、和当前同一刷新率），
//!   `ChangeDisplaySettingsEx` 不带 `CDS_UPDATEREGISTRY`：只改当前、不写进永久设置，重启后系统自己还原。
//! - **缩放**：Windows 没有公开接口，用业界通用的 `DisplayConfigGetDeviceInfo` / `DisplayConfigSetDeviceInfo`
//!   的未公开类型（-3 取、-4 设）。值是相对「推荐缩放」的档位偏移，档位表见 [`DPI_VALS`]。按显卡编号和源编号
//!   找显示器，不按序号。没有公开文档，以后的 Windows 可能改；失败时如实回报。
//! - **还原**：第一次改一块显示器之前记下原值，写进状态目录的 `display-restore.json`（会话进程崩溃了，下次启动时
//!   补还原）；还原时只有「当前仍是我们改成的那个」才改回去（别人在这期间改过就不动）。最后一个会话结束
//!   [`RESTORE_DELAY`] 后自动还原，主控端也可以主动要求还原。多个主控端都改了，以最后一个为准，都断开后还原成最初的。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use hp_control::{Display, Mode, Scale};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use windows::Win32::Devices::Display::{
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
    DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_DEVICE_INFO_TYPE, DISPLAYCONFIG_MODE_INFO,
    DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME,
    DisplayConfigGetDeviceInfo, DisplayConfigSetDeviceInfo, GetDisplayConfigBufferSizes,
    QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
};
use windows::Win32::Foundation::LUID;
use windows::Win32::Graphics::Gdi::{
    CDS_TEST, CDS_TYPE, ChangeDisplaySettingsExW, DEVMODEW, DISP_CHANGE_SUCCESSFUL,
    DM_DISPLAYFREQUENCY, DM_PELSHEIGHT, DM_PELSWIDTH, ENUM_CURRENT_SETTINGS,
    ENUM_DISPLAY_SETTINGS_FLAGS, ENUM_DISPLAY_SETTINGS_MODE, EnumDisplaySettingsExW,
};
use windows::core::PCWSTR;

/// 最后一个会话结束后多久自动还原
pub const RESTORE_DELAY: Duration = Duration::from_secs(3);

/// 缩放的档位（百分比）。DisplayConfig 的值是相对推荐档位的偏移
pub const DPI_VALS: [u32; 12] = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500];

/// 显示器的身份：显卡编号和源编号
#[derive(Clone, Copy, PartialEq)]
struct Source {
    adapter: LUID,
    id: u32,
}

impl Source {
    fn key(&self) -> String {
        format!("{:08x}{:08x}:{}", self.adapter.HighPart as u32, self.adapter.LowPart, self.id)
    }
}

struct Found {
    source: Source,
    gdi: Vec<u16>,
    name: String,
}

fn wide_str(w: &[u16]) -> String {
    let n = w.iter().position(|&c| c == 0).unwrap_or(w.len());
    String::from_utf16_lossy(&w[..n])
}

/// 当前启用的显示器
fn sources() -> Vec<Found> {
    let mut out = Vec::new();
    unsafe {
        let (mut np, mut nm) = (0u32, 0u32);
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut np, &mut nm).is_err() {
            return out;
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); np as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); nm as usize];
        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut np,
            paths.as_mut_ptr(),
            &mut nm,
            modes.as_mut_ptr(),
            None,
        )
        .is_err()
        {
            return out;
        }
        paths.truncate(np as usize);
        for p in &paths {
            let source = Source {
                adapter: p.sourceInfo.adapterId,
                id: p.sourceInfo.id,
            };
            if out.iter().any(|f: &Found| f.source == source) {
                continue; // 复制模式：同一个源接了几块屏
            }
            let mut sn = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                    size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                    adapterId: source.adapter,
                    id: source.id,
                },
                ..Default::default()
            };
            if DisplayConfigGetDeviceInfo(&mut sn.header) != 0 {
                continue;
            }
            let mut tn = DISPLAYCONFIG_TARGET_DEVICE_NAME {
                header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                    r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
                    size: size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32,
                    adapterId: p.targetInfo.adapterId,
                    id: p.targetInfo.id,
                },
                ..Default::default()
            };
            let name = if DisplayConfigGetDeviceInfo(&mut tn.header) == 0 {
                wide_str(&tn.monitorFriendlyDeviceName)
            } else {
                String::new()
            };
            let gdi: Vec<u16> = {
                let s = wide_str(&sn.viewGdiDeviceName);
                s.encode_utf16().chain([0]).collect()
            };
            out.push(Found { source, gdi, name });
        }
    }
    out
}

fn current_devmode(gdi: &[u16]) -> Option<DEVMODEW> {
    let mut dm = DEVMODEW {
        dmSize: size_of::<DEVMODEW>() as u16,
        ..Default::default()
    };
    unsafe {
        EnumDisplaySettingsExW(
            PCWSTR(gdi.as_ptr()),
            ENUM_CURRENT_SETTINGS,
            &mut dm,
            ENUM_DISPLAY_SETTINGS_FLAGS(0),
        )
        .as_bool()
        .then_some(dm)
    }
}

fn mode_of(dm: &DEVMODEW) -> Mode {
    Mode {
        width: dm.dmPelsWidth,
        height: dm.dmPelsHeight,
        hz: dm.dmDisplayFrequency,
    }
}

/// 显示器支持的模式（32 位色，去重）。和当前刷新率相同的排前面，再按面积从大到小
fn modes(gdi: &[u16], current_hz: u32) -> Vec<Mode> {
    let mut out: Vec<Mode> = Vec::new();
    for i in 0.. {
        let mut dm = DEVMODEW {
            dmSize: size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        let ok = unsafe {
            EnumDisplaySettingsExW(
                PCWSTR(gdi.as_ptr()),
                ENUM_DISPLAY_SETTINGS_MODE(i),
                &mut dm,
                ENUM_DISPLAY_SETTINGS_FLAGS(0),
            )
        };
        if !ok.as_bool() {
            break;
        }
        if dm.dmBitsPerPel != 32 {
            continue;
        }
        let m = mode_of(&dm);
        if !out.contains(&m) {
            out.push(m);
        }
    }
    out.sort_by_key(|m| {
        (
            m.hz != current_hz,
            std::cmp::Reverse(u64::from(m.width) * u64::from(m.height)),
            std::cmp::Reverse(m.hz),
        )
    });
    out
}

#[repr(C)]
struct DpiGet {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    min: i32,
    cur: i32,
    max: i32,
}

#[repr(C)]
struct DpiSet {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    rel: i32,
}

/// 读缩放：(推荐档位的下标, 当前偏移, 最大偏移)
fn read_scale(s: Source) -> Option<(usize, i32, i32)> {
    let mut p = DpiGet {
        header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_TYPE(-3),
            size: size_of::<DpiGet>() as u32,
            adapterId: s.adapter,
            id: s.id,
        },
        min: 0,
        cur: 0,
        max: 0,
    };
    if unsafe { DisplayConfigGetDeviceInfo(&mut p.header) } != 0 {
        return None;
    }
    // min 是「100%」相对推荐档位的偏移（≤ 0），所以推荐档位的下标是 -min
    let rec = usize::try_from(-p.min).ok()?;
    if rec >= DPI_VALS.len() || p.cur < p.min || p.cur > p.max {
        return None;
    }
    Some((rec, p.cur, p.max))
}

fn scale_of(s: Source) -> Option<Scale> {
    let (rec, cur, max) = read_scale(s)?;
    let cur_i = (rec as i32 + cur) as usize;
    let max_i = ((rec as i32 + max) as usize).min(DPI_VALS.len() - 1);
    Some(Scale {
        current: *DPI_VALS.get(cur_i)?,
        recommended: DPI_VALS[rec],
        options: DPI_VALS[..=max_i].to_vec(),
    })
}

fn write_scale(s: Source, percent: u32) -> Result<(), String> {
    let (rec, _, max) = read_scale(s).ok_or("读不到缩放（可能没有登录用户）")?;
    let idx = DPI_VALS
        .iter()
        .position(|&v| v == percent)
        .ok_or("不是可选的缩放档位")?;
    if idx as i32 > rec as i32 + max {
        return Err("这块显示器不支持这么大的缩放".into());
    }
    let p = DpiSet {
        header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
            r#type: DISPLAYCONFIG_DEVICE_INFO_TYPE(-4),
            size: size_of::<DpiSet>() as u32,
            adapterId: s.adapter,
            id: s.id,
        },
        rel: idx as i32 - rec as i32,
    };
    let r = unsafe { DisplayConfigSetDeviceInfo(&p.header) };
    if r != 0 {
        return Err(format!("DisplayConfigSetDeviceInfo 返回 {r}"));
    }
    Ok(())
}

fn set_mode(gdi: &[u16], m: &Mode) -> Result<(), String> {
    let mut dm = current_devmode(gdi).ok_or("读不到当前模式")?;
    dm.dmPelsWidth = m.width;
    dm.dmPelsHeight = m.height;
    dm.dmDisplayFrequency = m.hz;
    dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
    unsafe {
        let t = ChangeDisplaySettingsExW(PCWSTR(gdi.as_ptr()), Some(&dm), None, CDS_TEST, None);
        if t != DISP_CHANGE_SUCCESSFUL {
            return Err(format!("系统不接受这个模式（{}）", t.0));
        }
        // 不带 CDS_UPDATEREGISTRY：只改当前，不写进永久设置
        let r = ChangeDisplaySettingsExW(PCWSTR(gdi.as_ptr()), Some(&dm), None, CDS_TYPE(0), None);
        if r != DISP_CHANGE_SUCCESSFUL {
            return Err(format!("改分辨率失败（{}）", r.0));
        }
    }
    Ok(())
}

// ───────────────────────── 记录和还原 ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Change {
    display: String,
    original_mode: Option<Mode>,
    applied_mode: Option<Mode>,
    original_scale: Option<u32>,
    applied_scale: Option<u32>,
}

#[derive(Serialize, Deserialize)]
struct Record {
    format: String,
    version: u32,
    changes: Vec<Change>,
}

const RECORD_FORMAT: &str = "evershell-host-display-restore";

pub struct Displays {
    path: PathBuf,
    changes: Mutex<Vec<Change>>,
}

fn json_mode(m: &Mode) -> Mode {
    m.clone()
}

impl Displays {
    /// `path`：还原记录（状态目录里的 `display-restore.json`）。上次没还原的（会话进程崩溃）马上补还原
    pub fn open(path: PathBuf) -> Self {
        let d = Self {
            path,
            changes: Mutex::new(Vec::new()),
        };
        if let Ok(b) = std::fs::read(&d.path) {
            match serde_json::from_slice::<Record>(&b) {
                Ok(r) if r.format == RECORD_FORMAT && r.version == 1 => {
                    info!(count = r.changes.len(), "上次改过的显示设置还没还原，现在补上");
                    *d.changes.lock().unwrap() = r.changes;
                    d.restore();
                }
                _ => {
                    warn!("显示设置的还原记录格式不对，不用它");
                    let _ = std::fs::remove_file(&d.path);
                }
            }
        }
        d
    }

    fn save(&self, changes: &[Change]) {
        if changes.is_empty() {
            let _ = std::fs::remove_file(&self.path);
            return;
        }
        let r = Record {
            format: RECORD_FORMAT.into(),
            version: 1,
            changes: changes.to_vec(),
        };
        if let Ok(b) = serde_json::to_vec_pretty(&r)
            && let Err(e) = crate::vault::write_atomic(&self.path, &b)
        {
            warn!("无法保存显示设置的还原记录：{e}");
        }
    }

    pub fn has_changes(&self) -> bool {
        !self.changes.lock().unwrap().is_empty()
    }

    pub fn list(&self) -> Vec<Display> {
        let changed = self.changes.lock().unwrap().clone();
        sources()
            .into_iter()
            .filter_map(|f| {
                let dm = current_devmode(&f.gdi)?;
                let current = mode_of(&dm);
                let key = f.source.key();
                // 显示器的 DEVMODE 用的是 Anonymous2（位置、方向）那一支
                let pos = unsafe { dm.Anonymous1.Anonymous2.dmPosition };
                Some(Display {
                    primary: pos.x == 0 && pos.y == 0,
                    modes: modes(&f.gdi, current.hz),
                    scale: scale_of(f.source),
                    changed: changed.iter().any(|c| c.display == key),
                    id: key,
                    name: f.name,
                    current,
                })
            })
            .collect()
    }

    fn find(&self, id: &str) -> Option<Found> {
        sources().into_iter().find(|f| f.source.key() == id)
    }

    pub fn set_mode(&self, id: &str, width: u32, height: u32) -> Result<(), (&'static str, String)> {
        use hp_control::codes;
        let f = self.find(id).ok_or((codes::NO_DISPLAY, "找不到这块显示器".to_string()))?;
        let dm = current_devmode(&f.gdi).ok_or((codes::FAILED, "读不到当前模式".to_string()))?;
        let cur = mode_of(&dm);
        let want = Mode { width, height, hz: cur.hz };
        if !modes(&f.gdi, cur.hz).contains(&want) {
            return Err((codes::UNSUPPORTED, "显示器不支持这个分辨率（在当前刷新率下）".into()));
        }
        let mut changes = self.changes.lock().unwrap();
        let mut entry = changes
            .iter()
            .position(|c| c.display == id)
            .map(|i| changes.remove(i))
            .unwrap_or(Change {
                display: id.into(),
                original_mode: None,
                applied_mode: None,
                original_scale: None,
                applied_scale: None,
            });
        if entry.original_mode.is_none() {
            entry.original_mode = Some(json_mode(&cur));
        }
        entry.applied_mode = Some(want.clone());
        // 先记下来再改：改到一半崩溃也能补还原
        changes.push(entry);
        self.save(&changes);
        set_mode(&f.gdi, &want).map_err(|e| (codes::FAILED, e))?;
        info!(width, height, hz = want.hz, "已临时改分辨率");
        Ok(())
    }

    pub fn set_scale(&self, id: &str, percent: u32) -> Result<(), (&'static str, String)> {
        use hp_control::codes;
        let f = self.find(id).ok_or((codes::NO_DISPLAY, "找不到这块显示器".to_string()))?;
        let cur = scale_of(f.source).ok_or((codes::NO_USER, "读不到缩放（可能没有登录用户）".to_string()))?;
        if !cur.options.contains(&percent) {
            return Err((codes::UNSUPPORTED, "这块显示器没有这个缩放档位".into()));
        }
        let mut changes = self.changes.lock().unwrap();
        let mut entry = changes
            .iter()
            .position(|c| c.display == id)
            .map(|i| changes.remove(i))
            .unwrap_or(Change {
                display: id.into(),
                original_mode: None,
                applied_mode: None,
                original_scale: None,
                applied_scale: None,
            });
        if entry.original_scale.is_none() {
            entry.original_scale = Some(cur.current);
        }
        entry.applied_scale = Some(percent);
        changes.push(entry);
        self.save(&changes);
        write_scale(f.source, percent).map_err(|e| (codes::FAILED, e))?;
        info!(percent, "已临时改缩放");
        Ok(())
    }

    /// 还原所有改过的：当前仍是我们改成的那个才改回去
    pub fn restore(&self) {
        let mut changes = self.changes.lock().unwrap();
        for c in changes.iter() {
            let Some(f) = self.find(&c.display) else {
                info!("改过的显示器已经不在了，不用还原");
                continue;
            };
            if let (Some(orig), Some(applied)) = (&c.original_mode, &c.applied_mode) {
                match current_devmode(&f.gdi).map(|d| mode_of(&d)) {
                    Some(now) if now == *applied => match set_mode(&f.gdi, orig) {
                        Ok(()) => info!(width = orig.width, height = orig.height, hz = orig.hz, "已还原分辨率"),
                        Err(e) => warn!("还原分辨率失败：{e}"),
                    },
                    _ => info!("分辨率已经被别人改过，不还原"),
                }
            }
            if let (Some(orig), Some(applied)) = (c.original_scale, c.applied_scale) {
                match scale_of(f.source) {
                    Some(now) if now.current == applied => match write_scale(f.source, orig) {
                        Ok(()) => info!(percent = orig, "已还原缩放"),
                        Err(e) => warn!("还原缩放失败：{e}"),
                    },
                    Some(_) => info!("缩放已经被别人改过，不还原"),
                    None => warn!("读不到缩放，没法还原（可能没有登录用户）"),
                }
            }
        }
        changes.clear();
        self.save(&changes);
    }
}
