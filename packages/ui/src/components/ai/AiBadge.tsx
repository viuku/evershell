/** AI 标签页的「AI」徽标：标签、收起的标签组、状态栏共用。颜色随所在位置换（styles/ai.css） */
export function AiBadge({ tip = 'AI 正在使用该会话' }: { tip?: string }) {
  return (
    <span className="ai-badge" data-tip={tip}>
      AI
    </span>
  );
}
