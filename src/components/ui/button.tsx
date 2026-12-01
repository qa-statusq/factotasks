import { cn } from "@/lib/cn";
import { forwardRef } from "react";

/** success / warning / failed: status-coloured secondary buttons (a variant, because cn() does not
 * merge classes — an extra bg-* in className would lose to the secondary fill). */
type Variant = "primary" | "secondary" | "danger" | "success" | "warning" | "failed" | "record";
type Size = "sm" | "md" | "lg";

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

// Solid fills and hairlines, no gradients or glows. Colours change in 120ms; a press dips the button
// slightly and it springs back on release.
const base =
  "inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-semibold tracking-[-0.005em] transition-[background-color,border-color,color,box-shadow,transform] duration-200 ease-spring focus-visible:outline-hidden focus-visible:ring-[3px] focus-visible:ring-brand-500/35 focus-visible:ring-offset-1 focus-visible:ring-offset-surface active:scale-[0.97] active:duration-75 disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100";

const variants: Record<Variant, string> = {
  primary: "bg-brand-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(21,23,28,0.12)] hover:bg-brand-700",
  secondary: "border border-line bg-surface text-ink shadow-xs hover:border-ink/20 hover:bg-canvas",
  danger: "border border-line bg-surface text-red-600 hover:border-red-200 hover:bg-red-50",
  success: "border border-emerald-300 bg-emerald-50 text-emerald-800 hover:border-emerald-400 hover:bg-emerald-100",
  warning: "border border-amber-300 bg-amber-50 text-amber-800 hover:border-amber-400 hover:bg-amber-100",
  failed: "border border-red-200 bg-red-50 text-red-700 hover:border-red-300 hover:bg-red-100",
  record: "bg-rose-600 text-white hover:bg-rose-700",
};

const sizes: Record<Size, string> = {
  sm: "h-8 px-3 text-[13px]",
  md: "h-9 px-3.5 text-[13.5px]",
  lg: "h-11 px-5 text-[15px]",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "primary", size = "md", ...props }, ref) => (
    <button ref={ref} className={cn(base, variants[variant], sizes[size], className)} {...props} />
  )
);
Button.displayName = "Button";

/** Button LOOK for non-button elements (e.g. a <Link> that must not wrap a
 * <button> — <a><button> is invalid HTML and double-announced by screen
 * readers). Usage: <Link className={buttonClass()}>…</Link> */
export function buttonClass(variant: Variant = "primary", size: Size = "md", className?: string): string {
  return cn(base, variants[variant], sizes[size], className);
}
