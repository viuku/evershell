#!/bin/sh
# 把 CLAUDE.md 的守则和 docs/handbook/pitfalls.md 里能机械判断的规矩变成检查，违反就失败。
# scripts/check.sh ui / core 会自动跑它；单独跑：scripts/check-guards.sh
#
# 加新规矩：在下面照样子加一条 rule，写清楚对应哪条守则或哪个坑，违反时提示怎么改。
# 确实要破例时，把那一行的路径加进该规则的排除里，并在对应的分册写明原因。
cd "$(dirname "$0")/.."
# aws-lc 那条要用 cargo；Claude 桌面 App 起的 shell 里 cargo 不在 PATH
. scripts/dev-env.sh

failed=0
# rule 说明 命令：命令有输出就算违反
rule() {
  desc=$1
  shift
  hits=$("$@" 2>/dev/null)
  if [ -n "$hits" ]; then
    echo "✗ $desc"
    printf '%s\n' "$hits" | head -10 | sed 's/^/    /'
    failed=1
  fi
}

# 守则 1：packages/ui 不能依赖 Tauri，平台能力走 SshBackend 接口
rule "packages/ui 里出现了 @tauri-apps（守则 1：平台能力走 types.ts 的接口）" \
  grep -rn --include='*.ts' --include='*.tsx' "@tauri-apps/" packages/ui/src

# 守则 5：本地数据只经过 core/storage.ts
rule "packages/ui 里直接读写了浏览器存储（守则 5：改用 core/storage.ts）" \
  sh -c "grep -rn --include='*.ts' --include='*.tsx' -E '(localStorage|sessionStorage|indexedDB)\.' packages/ui/src | grep -v 'packages/ui/src/core/storage.ts'"

# 守则 3：界面里不写死 ⌘，快捷键文字走 core/platform.ts
rule "组件里写死了 ⌘（守则 3：用 core/platform.ts 的 shortcutLabel / modEnterLabel）" \
  grep -rn --include='*.tsx' --include='*.ts' "⌘" packages/ui/src/components

# 坑：左边状态栏每秒刷新一次，给里面的元素加 transform 过渡或关键帧动画，macOS 上内存会一直涨
rule "styles/sidebar.css 里用了 transform 的过渡或动画（改用脚本挪，见 core/slide.ts 和 pitfalls.md「左边状态栏的柱状图」）" \
  grep -n -E '^ *(transition(-property)?: *[^;]*(transform|all)|animation(-name)?:|@keyframes)' packages/ui/src/styles/sidebar.css

# 坑：中文输入法用回车上屏时，按回车就触发动作的地方不能把它当成回车（pitfalls.md「中文输入法用回车上屏，会被当成回车」）
rule "组件里判断回车前没先判断输入法（同一行或前两行加 isImeKey(e.nativeEvent)，见 core/platform.ts）" \
  sh -c "find packages/ui/src/components -name '*.tsx' -o -name '*.ts' | xargs awk 'FNR == 1 { p1 = \"\"; p2 = \"\" } /key [!=]== .Enter./ && !(/isImeKey/ || p1 ~ /isImeKey/ || p2 ~ /isImeKey/) { print FILENAME \":\" FNR \": \" \$0 } { p2 = p1; p1 = \$0 }'"

# 坑：tsconfig.json 排除了 __tests__，测试用的那份不清空 exclude 就会继承下来，测试文件一条都不做类型检查
rule "packages/ui/tsconfig.test.json 里没有 \"exclude\": []（测试文件会被排除在类型检查外，见 quality.md「什么必须有测试」）" \
  sh -c "grep -q '\"exclude\": *\[\]' packages/ui/tsconfig.test.json || echo packages/ui/tsconfig.test.json"

# 坑：内核起后台任务要用 crate::spawn，否则 WASM 跑不起来。rdp-core 本来就不起任务（运行时无关，由宿主驱动），也一起查
rule "内核里直接起了 tokio / 系统线程（用 crate::spawn，见 pitfalls.md）" \
  sh -c "grep -rn -E 'tokio::spawn|thread::spawn' crates/ssh-core/src crates/vault/src crates/ssh-wasm/src crates/rdp-core/src | grep -v 'crates/ssh-core/src/lib.rs:.*tokio::spawn(fut)'"

# 坑：计时也要走内核自己的 crate::now / crate::sleep，std::time::Instant 和 tokio::time 在浏览器里会 panic
rule "内核里直接用了 std::time::Instant 或 tokio::time（用 crate::now / crate::sleep，见 architecture.md 运行时约定）" \
  sh -c "grep -rn -E 'std::time::Instant|tokio::time' crates/ssh-core/src crates/vault/src crates/ssh-wasm/src crates/rdp-core/src | grep -v -E 'crates/ssh-core/src/lib.rs:[0-9]+:(pub\(crate\) use std::time::Instant;| +tokio::time::sleep\(d\)\.await)\$'"

# 安全：同步服务管理后台的页面不拼 HTML，账号名、设备名是用户填的（docs/specs/sync-admin.md「管理后台」）
rule "services/sync/src/admin/ 里出现了 innerHTML（用 textContent / createElement，见 docs/specs/sync-admin.md）" \
  grep -rn "innerHTML" services/sync/src/admin

# 安全：限流按请求方 IP 分网络计数，取 IP 的请求头只在 limit.ts、node.ts 里读，别处直接信了就能被伪造（docs/specs/sync.md「限流」）
rule "services/sync/src 里在 limit.ts、node.ts 以外读了 CF-Connecting-IP / X-Forwarded-For（改用 deps.clientIp，见 docs/specs/sync.md「限流」）" \
  sh -c "grep -rni -E 'cf-connecting-ip|x-forwarded-for|x-real-ip' services/sync/src | grep -v -E '^services/sync/src/(limit|node)\.ts:'"

# 坑：aws-lc-rs 编不出 WASM，加密后端只用 ring。查的是实际编译的依赖图（所有平台，不含测试专用的依赖），
# 不查 Cargo.lock：sspi 默认开着 rustls?/aws-lc-rs 这种弱依赖特性，Cargo.lock 里会出现 aws-lc-rs，但并不编译它
# （pitfalls.md「Cargo.lock 里有 aws-lc-rs，实际并不编译」）。cargo tree 跑不起来时把报错当成违反打印出来，不悄悄放过
# 先跑一遍只看成没成、顺便把依赖下载好，第二遍只取正常输出：下载时的「Downloaded aws-lc-rs」打在报错输出里，
# 混进来会误报（2026-12-16 GitHub 上换了依赖、没有缓存时遇到）
rule "实际编译的依赖里出现了 aws-lc（只能用 ring，见 pitfalls.md；用 cargo tree -e normal,build --target all -i aws-lc-rs 找是谁拉进来的）" \
  sh -c 'tree() { cargo tree -e normal,build --target all --prefix none; }; err=$(tree 2>&1 >/dev/null) || { printf "cargo tree 运行失败：%s\n" "$err" | head -5; exit 0; }; tree 2>/dev/null | grep -i "aws-lc" | sed "s/ (\*)\$//" | sort -u'

if [ $failed = 0 ]; then
  echo "守则检查全部通过"
else
  exit 1
fi
