interface Props {
  checked: boolean;
  onChange(checked: boolean): void;
  disabled?: boolean;
  /** 说明文字的元素 id；没有可见的说明时用 ariaLabel */
  labelledBy?: string;
  ariaLabel?: string;
}

/** Mac 式开关。是按钮，空格、回车都能切换（浏览器自带） */
export function Switch({ checked, onChange, disabled, labelledBy, ariaLabel }: Props) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-label={ariaLabel}
      className="switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}
