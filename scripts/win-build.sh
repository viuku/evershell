#!/bin/bash
# 在一台 Windows 电脑上编译、测试（高性能模式的被控端 apps/host 只在 Windows 上有实际内容）。
# 做法见 docs/handbook/environment.md「在 Windows 上编译和测试」。
#
# 用法：
#   scripts/win-build.sh sync              把当前文件夹的源码整个送到 Windows 的 <目录>\evershell（先删掉旧的）
#   scripts/win-build.sh cargo <参数…>      在 Windows 上跑 cargo（工作目录 <目录>\evershell，产物在 <目录>\target）
#   scripts/win-build.sh sync-cargo <参数…> 先 sync 再 cargo
#   scripts/win-build.sh ps <脚本.ps1>      把一段 PowerShell 传过去运行（UTF-8 输出），跑完删掉
#   scripts/win-build.sh host-package      出高性能组件的安装包：同步源码 → 按 host-release 编被控端和图标程序 →
#                                          压缩成安装包要嵌的数据 → 编 EverShellHostSetup.exe → 取回
#                                          apps/desktop/src-tauri/resources/host/（安装包、host-version.txt、SHA256SUMS.txt）
#
# 连接信息从环境变量读（仓库里不写任何地址、账户、密钥路径）：
#   EVERSHELL_WIN_SSH   SSH 目标，例如 user@100.x.y.z（必填）
#   EVERSHELL_WIN_KEY   SSH 私钥文件（可选，不设就用 ssh 的默认配置）
#   EVERSHELL_WIN_DIR   Windows 上的工作目录，默认 D:\dev；里面要先放好 cargo.cmd（见上面那份文档）
#
# 例：EVERSHELL_WIN_SSH=me@pc scripts/win-build.sh sync-cargo clippy -p evershell-host -- -D warnings
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR=${EVERSHELL_WIN_DIR:-'D:\dev'}
SSH_OPTS=(-o ConnectTimeout=10 -o BatchMode=yes -o ServerAliveInterval=30)
if [ -n "${EVERSHELL_WIN_KEY:-}" ]; then
  SSH_OPTS+=(-i "$EVERSHELL_WIN_KEY")
fi
# scp 用正斜杠的路径
DIR_FWD=${DIR//\\//}

usage() {
  sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

sync() {
  local tmp
  tmp=$(mktemp -d)
  # 这个 trap 只管本函数：用完就撤，不然外层函数返回时还会再触发一次，那时 tmp 已经不存在（set -u 下报错）
  trap 'rm -rf "${tmp:-}"; trap - RETURN' RETURN
  tar czf "$tmp/src.tgz" -C "$ROOT" --exclude ./target --exclude node_modules --exclude ./.git \
    --exclude ./build --exclude './apps/*/dist' --exclude './packages/*/dist' .
  scp -q "${SSH_OPTS[@]}" "$tmp/src.tgz" "$EVERSHELL_WIN_SSH:$DIR_FWD/evershell-src.tgz"
  ssh "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH" \
    "cmd /c \"(if exist $DIR\\evershell rmdir /s /q $DIR\\evershell) && mkdir $DIR\\evershell && tar xzf $DIR\\evershell-src.tgz -C $DIR\\evershell && echo synced\""
}

cargo_win() {
  ssh "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH" "cmd /c \"$DIR\\cargo.cmd $*\""
}

ps_win() {
  local file=$1 name tmp
  [ -f "$file" ] || { echo "找不到 $file"; exit 2; }
  name="evershell-$$.ps1"
  tmp=$(mktemp)
  # 带 BOM 的 UTF-8，输出也设成 UTF-8，不然中文是乱码
  { printf '\357\273\277$ProgressPreference="SilentlyContinue"\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n'; cat "$file"; } > "$tmp"
  scp -q "${SSH_OPTS[@]}" "$tmp" "$EVERSHELL_WIN_SSH:$DIR_FWD/$name"
  rm -f "$tmp"
  ssh "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH" \
    "powershell -NoProfile -ExecutionPolicy Bypass -File $DIR\\$name & del $DIR\\$name"
}

host_package() {
  local out="$ROOT/apps/desktop/src-tauri/resources/host"
  local version
  version=$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/Cargo.toml" | head -1)
  [ -n "$version" ] || { echo "读不到版本号"; exit 1; }
  sync
  cargo_win build --profile host-release -p evershell-host
  ssh "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH" \
    "cmd /c \"(if exist $DIR\\pkg rmdir /s /q $DIR\\pkg) && $DIR\\target\\host-release\\evershell-host.exe pack $DIR\\pkg\\payload $DIR\\target\\host-release\\evershell-host.exe $DIR\\target\\host-release\\evershell-host-tray.exe\""
  ssh "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH" \
    "cmd /c \"set EVERSHELL_SETUP_PAYLOAD=$DIR\\pkg\\payload&& $DIR\\cargo.cmd build --profile host-release -p evershell-host-setup\""
  mkdir -p "$out"
  scp -q "${SSH_OPTS[@]}" "$EVERSHELL_WIN_SSH:$DIR_FWD/target/host-release/EverShellHostSetup.exe" "$out/EverShellHostSetup.exe"
  printf '%s\n' "$version" > "$out/host-version.txt"
  (cd "$out" && shasum -a 256 EverShellHostSetup.exe > SHA256SUMS.txt)
  echo "安装包：$out/EverShellHostSetup.exe"
  echo "版本：$version"
  echo "大小：$(wc -c < "$out/EverShellHostSetup.exe" | tr -d ' ') 字节"
  echo "SHA-256：$(cut -d' ' -f1 "$out/SHA256SUMS.txt")"
}

[ $# -ge 1 ] || usage
: "${EVERSHELL_WIN_SSH:?要设环境变量 EVERSHELL_WIN_SSH（例如 user@host），见脚本开头的说明}"
cmd=$1
shift
case "$cmd" in
  sync) sync ;;
  cargo) [ $# -ge 1 ] || usage; cargo_win "$@" ;;
  sync-cargo) [ $# -ge 1 ] || usage; sync; cargo_win "$@" ;;
  ps) [ $# -eq 1 ] || usage; ps_win "$1" ;;
  host-package) host_package ;;
  *) usage ;;
esac
