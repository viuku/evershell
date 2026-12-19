// Windows 上：
// 1. 照 airhand v0.5.1 的 client/src-tauri/build.rs：Media Foundation 延迟加载。Windows N/KN 版（没装媒体功能包）
//    没有 mfplat.dll，延迟加载后程序仍能启动，并自动退回软件编码。
// 2. 版本资源和图标（见 version_resource）：「设置 → 应用」、文件属性里看得到版本号，EverShell 也按它判断要不要更新。
use std::path::{Path, PathBuf};

fn main() {
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("windows-msvc") {
        return;
    }
    println!("cargo:rustc-link-arg-bin=evershell-host=/DELAYLOAD:mfplat.dll");
    println!("cargo:rustc-link-arg-bin=evershell-host=/IGNORE:4199");
    println!("cargo:rustc-link-lib=delayimp");
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("assets");
    for (bin, desc) in [
        (
            "evershell-host",
            "EverShell high-performance component (service)",
        ),
        (
            "evershell-host-tray",
            "EverShell high-performance component (notification area)",
        ),
    ] {
        if let Some(res) = version_resource(bin, desc, &assets.join("tray-active.ico")) {
            println!("cargo:rustc-link-arg-bin={bin}={}", res.display());
        }
    }
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/tray-active.ico");
}

/// 写一个 .rc（图标 + VERSIONINFO），用 Windows SDK 的 rc.exe 编成 .res，返回路径。找不到 rc.exe 时给警告、不带资源
/// （`scripts/win-build.sh` 经 vcvars64 设好了 PATH，正式构建都找得到）
fn version_resource(bin: &str, desc: &str, icon: &Path) -> Option<PathBuf> {
    let out = PathBuf::from(std::env::var("OUT_DIR").ok()?);
    let version = std::env::var("CARGO_PKG_VERSION").ok()?;
    let mut nums: Vec<u32> = version
        .split(['.', '-'])
        .filter_map(|p| p.parse().ok())
        .collect();
    nums.resize(4, 0);
    let comma = nums
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let rc = out.join(format!("{bin}.rc"));
    let res = out.join(format!("{bin}.res"));
    let esc = |p: &Path| p.display().to_string().replace('\\', "\\\\");
    std::fs::write(
        &rc,
        format!(
            r#"#pragma code_page(65001)
1 ICON "{icon}"
1 VERSIONINFO
FILEVERSION {comma}
PRODUCTVERSION {comma}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "CompanyName", "EverShell"
      VALUE "FileDescription", "{desc}"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "{bin}"
      VALUE "OriginalFilename", "{bin}.exe"
      VALUE "ProductName", "EverShell"
      VALUE "ProductVersion", "{version}"
      VALUE "LegalCopyright", "GPL-3.0-or-later"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
"#,
            icon = esc(icon),
        ),
    )
    .ok()?;
    let status = std::process::Command::new("rc.exe")
        .args(["/nologo", "/fo"])
        .arg(&res)
        .arg(&rc)
        .status();
    match status {
        Ok(s) if s.success() => Some(res),
        _ => {
            println!("cargo:warning=找不到 rc.exe 或编译资源失败，{bin}.exe 不带版本信息和图标");
            None
        }
    }
}
