"use client";

import { cn } from "@/lib/cn";

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled,
  disabledTitle,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  description?: string;
  /** Read-only: the value is shown but this account may not write it. Renders
   * an honestly-inert control instead of one that flips and snaps back on the
   * server's 400. */
  disabled?: boolean;
  disabledTitle?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      {(label || description) && (
        <div className="flex flex-col gap-0.5">
          {label && <div className="text-sm font-medium text-ink">{label}</div>}
          {description && <div className="text-xs text-ink-subtle">{description}</div>}
        </div>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        title={disabled ? disabledTitle : undefined}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-[3px] focus-visible:ring-ink/20 focus-visible:ring-offset-1",
          checked ? "bg-brand-600" : "bg-ink/20",
          disabled ? "cursor-not-allowed opacity-50" : !checked && "hover:bg-ink/30"
        )}
      >
        <span
          className={cn(
            "inline-block h-5 w-5 transform rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.2)] transition-transform duration-300 ease-spring",
            checked && "dark:bg-on-ink",
            checked ? "translate-x-[22px]" : "translate-x-0.5"
          )}
        />
      </button>
    </div>
  );
}
