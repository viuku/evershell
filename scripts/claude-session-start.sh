#!/bin/sh
# Claude Code 的 SessionStart 钩子（配置在 .claude/settings.json）。
# 把 scripts/dev-env.sh 里的环境写进 $CLAUDE_ENV_FILE，之后这个会话里每条命令都带着它，
# 不用再手动 export PATH。平时不输出任何东西，免得占上下文；
# 只有外部项目清单超过 14 天没核对时输出一行提醒（scripts/check-upstreams.sh --stale，不联网）。
root=$(cd "$(dirname "$0")/.." && pwd)
"$root/scripts/check-upstreams.sh" --stale 14 2>/dev/null || true
[ -n "$CLAUDE_ENV_FILE" ] || exit 0
printf '. "%s/scripts/dev-env.sh"\n' "$root" >> "$CLAUDE_ENV_FILE"
