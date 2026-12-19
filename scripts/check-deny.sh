#!/bin/sh
# 用 cargo-deny 查 Rust 依赖：安全公告、协议、来源，配置在 deny.toml。scripts/check.sh deny 会调用它，CI 也跑它。
# 要先装：cargo install --locked cargo-deny。要联网（拉 RustSec 公告库、下载依赖的源码包）。
#
#   scripts/check-deny.sh                     全部四项
#   scripts/check-deny.sh advisories          只查安全公告（也可以是 licenses / bans / sources，可以给多个）
#
# 为什么不直接 cargo deny check：vendor/ 下打过补丁的 russh 对 cargo 来说是本地路径上的包，
# cargo-deny 只拿 crates.io 来的包去对安全公告，会把它漏掉，而 russh 恰恰是公告最多的依赖。
# 所以先导出依赖信息，把 vendor/ 里的包标成 crates.io 上的同名同版本，再交给 cargo-deny。
# 补丁只改了浏览器里的计时和关闭通道的处理，没修任何安全问题，原版有的公告就当它也有。
# vendor/airhand 里的包（协议库两个、中转服务器）不在 crates.io 上（RustSec 也就没有它们的公告），不标，照本地包处理；
# 它们的上游更新和安全修复靠 scripts/check-upstreams.sh 手动跟（vendor/README.md）。
set -e
cd "$(dirname "$0")/.."
. scripts/dev-env.sh

command -v cargo-deny >/dev/null || { echo "没装 cargo-deny：cargo install --locked cargo-deny" >&2; exit 1; }

dir=${CARGO_TARGET_DIR:-target}/deny
mkdir -p "$dir"
cargo metadata --format-version 1 --locked > "$dir/metadata.json"
python3 - "$dir/metadata.json" <<'EOF'
import json, os, sys
path = sys.argv[1]
meta = json.load(open(path, encoding='utf-8'))
vendor = os.path.join(meta['workspace_root'], 'vendor') + os.sep
marked = []
for pkg in meta['packages']:
    if pkg['source'] is None and pkg['manifest_path'].startswith(vendor) \
            and not pkg['manifest_path'].startswith(vendor + 'airhand' + os.sep):
        pkg['source'] = 'registry+https://github.com/rust-lang/crates.io-index'
        marked.append(f"{pkg['name']} {pkg['version']}")
json.dump(meta, open(path, 'w', encoding='utf-8'))
print('vendor/ 里按 crates.io 同版本查公告的包：' + ('、'.join(marked) or '（没有）'))
EOF
cargo deny --metadata-path "$dir/metadata.json" check "$@"
