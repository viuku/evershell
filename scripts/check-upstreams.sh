#!/bin/sh
# 看用到的外部项目有没有更新：逐个列出清单（scripts/upstreams.tsv）里「核对到」那天之后的新版本和安全公告。
#
#   scripts/check-upstreams.sh            全部
#   scripts/check-upstreams.sh airhand    只看名字里带这个词的
#   scripts/check-upstreams.sh --stale 14 清单里最早的「核对到」超过 14 天时只输出一行提醒，否则不输出（给会话开始的钩子用，不联网）
#
# 只读：用 gh 查 GitHub 的发行、提交和安全公告，不下载、不改任何东西。看完以后把清单里的「核对到」改成当天。
# 没有发行的项目只看提交；仓库没开安全公告的显示 0，不代表没有漏洞（Rust 依赖另有 scripts/check.sh deny）。
set -u
cd "$(dirname "$0")/.."
list=scripts/upstreams.tsv

if [ "${1:-}" = "--stale" ]; then
  days=${2:-14}
  oldest=$(grep -v '^#' "$list" | awk -F'\t' 'NF>=5{print $5}' | sort | head -1)
  [ -n "$oldest" ] || exit 0
  now=$(date +%s)
  then=$(date -j -f %Y-%m-%d "$oldest" +%s 2>/dev/null || date -d "$oldest" +%s 2>/dev/null) || exit 0
  age=$(( (now - then) / 86400 ))
  if [ "$age" -gt "$days" ]; then
    echo "外部项目清单已有 $age 天没核对（scripts/upstreams.tsv 里最早的是 $oldest）：跑一遍 scripts/check-upstreams.sh，把有用的更新和安全公告告诉所有者，再更新清单里的日期。"
  fi
  exit 0
fi

command -v gh >/dev/null 2>&1 || { echo "需要 gh（GitHub 命令行）" >&2; exit 1; }
want=${1:-}
tab=$(printf '\t')
grep -v '^#' "$list" | while IFS="$tab" read -r name repo kind pin seen note; do
  [ -n "$name" ] || continue
  case "$name" in *"$want"*) ;; *) continue ;; esac
  case "$pin" in
    lock:*) c=${pin#lock:}; pin=$(awk -v c="$c" '$0=="name = \""c"\""{getline; gsub(/"/,"",$3); print $3; exit}' Cargo.lock) ;;
    npm:*) p=${pin#npm:}; pin=$(grep "\"$p\"" packages/ui/package.json | head -1 | sed 's/.*: *"\([^"]*\)".*/\1/') ;;
  esac
  echo "■ $name（$kind）  现在用的：${pin:--}  核对到：$seen"
  echo "  $note"
  rel=$(gh api "repos/$repo/releases?per_page=30" --jq "[.[] | select(.draft|not) | select(.published_at > \"${seen}T23:59:59Z\")] | \"\(length)\t\(.[0].tag_name // \"\")\t\(.[0].published_at // \"\" | .[0:10])\t\([.[] | select(.prerelease|not)] | length)\"" 2>/dev/null) || rel=
  if [ -z "$rel" ]; then
    echo "  发行：查不到（仓库改名、没有权限或网络不通）"
  else
    n=$(printf '%s' "$rel" | cut -f1); tag=$(printf '%s' "$rel" | cut -f2); when=$(printf '%s' "$rel" | cut -f3); stable=$(printf '%s' "$rel" | cut -f4)
    if [ "$n" = 0 ]; then echo "  发行：核对之后没有新的"; else echo "  发行：核对之后有 $n 个新的（其中正式版 $stable 个），最新 $tag（$when）"; fi
  fi
  last=$(gh api "repos/$repo/commits?per_page=1" --jq '.[0].commit.committer.date[0:10]' 2>/dev/null) || last=
  [ -n "$last" ] && echo "  最近一次提交：$last"
  adv=$(gh api "repos/$repo/security-advisories?per_page=50" --jq ".[] | select(.published_at > \"${seen}T23:59:59Z\") | \"    \(.published_at[0:10]) \(.severity) \(.ghsa_id) \(.summary[0:70])\"" 2>/dev/null) || adv=
  if [ -n "$adv" ]; then
    echo "  ⚠ 核对之后公布的安全公告："
    printf '%s\n' "$adv"
  else
    echo "  安全公告：核对之后没有新的"
  fi
done
