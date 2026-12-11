//! 终端字体选择要的本机等宽字体列表（docs/specs/terminal-font.md）。
//! Mac 用 AppKit 的字体管理器列；别的系统先返回 None，界面改用检测常见字体的名单

use tauri::AppHandle;

/// 本机装的等宽字体的族名，CSS 里能直接用。列不出（别的系统、AppKit 什么都没给）时返回 None，
/// 界面改用检测常见字体的名单。界面还会用网页视图再量一遍，去掉实际不等宽的
#[tauri::command]
pub async fn local_monospace_fonts(app: AppHandle) -> Result<Option<Vec<String>>, String> {
    #[cfg(target_os = "macos")]
    {
        // NSFontManager 只能在主线程用
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(objc2::MainThreadMarker::new().map(mac::monospace_families));
        })
        .map_err(|e| format!("无法读取字体列表：{e}"))?;
        let families = rx.await.map_err(|_| "无法读取字体列表".to_string())?;
        // 外层 None：不在主线程（不会发生）；内层 None 或空：AppKit 没给列表，交给界面退回检测
        let families = families.ok_or_else(|| "无法读取字体列表".to_string())?;
        Ok(families.filter(|f| !f.is_empty()))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// 去掉空名字和 `.` 开头的系统内部字体（如 `.SF NS Mono`，网页里用不了），去重、排序
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn clean_families(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = names
        .into_iter()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty() && !n.starts_with('.'))
        .collect();
    out.sort();
    out.dedup();
    out
}

#[cfg(target_os = "macos")]
mod mac {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSFont, NSFontManager, NSFontTraitMask};

    /// 带「等宽」特征的字体（字体册里「固定宽度」那一组），取它们的族名。AppKit 没给列表时为 None
    pub fn monospace_families(mtm: MainThreadMarker) -> Option<Vec<String>> {
        let manager = NSFontManager::sharedFontManager(mtm);
        let names = manager.availableFontNamesWithTraits(NSFontTraitMask::FixedPitchFontMask)?;
        let families = names
            .iter()
            .filter_map(|name| NSFont::fontWithName_size(&name, 12.0))
            .filter_map(|font| font.familyName())
            .map(|family| family.to_string());
        Some(super::clean_families(families))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_dedupes_and_sorts() {
        let names = ["Menlo", ".SF NS Mono", "Andale Mono", "Menlo", "  ", "Courier New "].map(String::from);
        assert_eq!(clean_families(names), ["Andale Mono", "Courier New", "Menlo"]);
    }
}
