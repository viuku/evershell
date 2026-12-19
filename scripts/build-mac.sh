#!/bin/sh
# 打 Mac 正式版：签名编译出 EverShell.app，放进仓库根目录的 build/（不打 dmg，不公证）。
# 签名证书见 apps/desktop/src-tauri/tauri.macos.conf.json；没有证书时：
#   APPLE_SIGNING_IDENTITY=- scripts/build-mac.sh
set -e
cd "$(dirname "$0")/.."

# 高性能组件的安装包随应用附带（apps/desktop/src-tauri/resources/host/，docs/handbook/release.md）。
# 缺了照样打包，只是「在远程桌面中安装」「获取安装包」显示「此功能尚未提供」：提示一下，不中断
host_dir=apps/desktop/src-tauri/resources/host
if [ ! -s "$host_dir/EverShellHostSetup.exe" ] || [ ! -s "$host_dir/host-version.txt" ]; then
  echo "提示：$host_dir 中缺少 EverShellHostSetup.exe 或 host-version.txt。" >&2
  echo "      这次打出的应用无法安装、更新高性能组件。要附带安装包，请先在 Windows 上运行 scripts/win-build.sh host-package。" >&2
fi

npm run tauri -w @evershell/desktop -- build

mkdir -p build
rm -rf build/EverShell.app
# ditto 是 macOS 自带的复制工具，原样保留签名和扩展属性
ditto target/release/bundle/macos/EverShell.app build/EverShell.app
codesign --verify --deep --strict build/EverShell.app
# 中间产物删掉：所有者在访达、聚焦搜索里只该看到 build/ 这一份
rm -rf target/release/bundle/macos/EverShell.app
echo "已生成 build/EverShell.app"
