// 1. 嵌进去的数据：环境变量 EVERSHELL_SETUP_PAYLOAD 指向 `evershell-host pack` 的输出目录时拷进 OUT_DIR，没有就写空文件。
// 2. Windows 上：要管理员的清单、动态库只从系统目录加载、从网络位置启动时先整个读进本机（/SWAPRUN:NET、/SWAPRUN:CD）、版本资源和图标。
use std::path::{Path, PathBuf};

const FILES: [&str; 3] = [
    "evershell-host.exe.lzms",
    "evershell-host-tray.exe.lzms",
    "payload.txt",
];

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    println!("cargo:rerun-if-env-changed=EVERSHELL_SETUP_PAYLOAD");
    let src = std::env::var_os("EVERSHELL_SETUP_PAYLOAD").map(PathBuf::from);
    for f in FILES {
        let dst = out.join(f);
        match &src {
            Some(dir) => {
                let p = dir.join(f);
                println!("cargo:rerun-if-changed={}", p.display());
                std::fs::copy(&p, &dst).unwrap_or_else(|e| panic!("缺少 {}：{e}", p.display()));
            }
            None => std::fs::write(&dst, b"").expect("写 OUT_DIR"),
        }
    }
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("windows-msvc") {
        return;
    }
    for arg in [
        "/MANIFEST:EMBED",
        "/MANIFESTUAC:level='requireAdministrator'",
        "/SWAPRUN:NET",
        "/SWAPRUN:CD",
        // 启动时要的动态库（cabinet.dll 等）只从系统目录加载：默认先找程序所在的目录，那是使用者的下载文件夹、
        // 临时目录，普通程序放一个同名的就能以管理员身份执行（0x800 = LOAD_LIBRARY_SEARCH_SYSTEM32）
        "/DEPENDENTLOADFLAG:0x800",
    ] {
        println!("cargo:rustc-link-arg-bins={arg}");
    }
    let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../host/assets/tray-active.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    if let Some(res) = version_resource(&out, &icon) {
        println!("cargo:rustc-link-arg-bins={}", res.display());
    }
}

/// 图标 + VERSIONINFO，用 Windows SDK 的 rc.exe 编成 .res（做法同 apps/host/build.rs）
fn version_resource(out: &Path, icon: &Path) -> Option<PathBuf> {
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
    let rc = out.join("setup.rc");
    let res = out.join("setup.res");
    let icon = icon.display().to_string().replace('\\', "\\\\");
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
      VALUE "FileDescription", "EverShell high-performance component setup"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "EverShellHostSetup"
      VALUE "OriginalFilename", "EverShellHostSetup.exe"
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
"#
        ),
    )
    .ok()?;
    match std::process::Command::new("rc.exe")
        .args(["/nologo", "/fo"])
        .arg(&res)
        .arg(&rc)
        .status()
    {
        Ok(s) if s.success() => Some(res),
        _ => {
            println!("cargo:warning=找不到 rc.exe 或编译资源失败，安装包不带版本信息和图标");
            None
        }
    }
}
