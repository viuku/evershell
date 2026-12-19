export interface SegmentOption<T extends string> {
  id: T;
  label: string;
  /** 不能选时为 true，tip 写原因（禁用的按钮不出提示，所以用 aria-disabled） */
  disabled?: boolean;
  tip?: string;
}

interface Props<T extends string> {
  options: SegmentOption<T>[];
  value: T;
  onChange(value: T): void;
  ariaLabel: string;
  /** 小号用于弹窗里的页签和筛选 */
  size?: 'normal' | 'small';
  /** 用作面板切换时是 tablist，用作筛选时是 group */
  role?: 'tablist' | 'group';
  className?: string;
}

/** Mac 式分段控件，和设计稿里的底部面板切换一致 */
export function Segmented<T extends string>({ options, value, onChange, ariaLabel, size = 'normal', role = 'tablist', className }: Props<T>) {
  return (
    <div role={role} aria-label={ariaLabel} className={`seg seg--${size}${className ? ` ${className}` : ''}`}>
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role={role === 'tablist' ? 'tab' : undefined}
            aria-selected={role === 'tablist' ? on : undefined}
            aria-pressed={role === 'group' ? on : undefined}
            className={`seg__item${on ? ' seg__item--on' : ''}${o.disabled ? ' seg__item--disabled' : ''}`}
            aria-disabled={o.disabled || undefined}
            data-tip={o.tip}
            onClick={() => {
              if (!o.disabled) onChange(o.id);
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
