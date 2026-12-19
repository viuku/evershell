# 高性能组件的安装包（随 Mac 版附带）

这个目录整个作为资源打进 EverShell.app（`tauri.macos.conf.json` 的 `bundle.resources`，装好后在 `Contents/Resources/host/`）。
应用从这里取安装包，用于「获取安装包」和「在远程桌面中安装」（`src/stream/v2/installer.rs`）。

| 文件 | 内容 |
|---|---|
| `EverShellHostSetup.exe` | Windows 上的高性能组件安装包（`scripts/win-build.sh host-package` 在 Windows 上编好后放到这里）。无参数：交互安装；`/quiet`：静默安装，退出码 0 表示成功；`/uninstall`：卸载，可以和 `/quiet` 一起用。自带「需要管理员」的清单。不超过 8 MB（经远程桌面的虚拟盘传过去，单个文件的上限） |
| `host-version.txt` | 一行，安装包的版本号（设置页显示、比较「更新」用） |

这两个文件是编译产物，不进仓库（根目录 `.gitignore`）。没有它们时应用照常编译、运行，这几项功能显示「此功能尚未提供」；
`scripts/build-mac.sh` 打包时会提示缺少。本说明文件也会被打进应用，无害。
