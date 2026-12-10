// shadcn-style button, as a source file that we own.
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils.ts";

const variants = {
  default: "bg-primary text-primary-foreground hover:opacity-90",
  outline: "border border-input bg-background hover:bg-accent",
  ghost: "hover:bg-accent",
  danger: "bg-danger text-white hover:opacity-90",
  subtle: "bg-muted hover:bg-accent",
} as const;
const sizes = {
  sm: "h-7 px-2.5 text-xs gap-1.5",
  md: "h-8 px-3 text-[13px] gap-2",
  lg: "h-10 px-4 text-sm gap-2",
  icon: "h-8 w-8",
  iconSm: "h-7 w-7",
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ className, variant = "outline", size = "md", type = "button", ...p }, ref) {
  return (
    <button ref={ref} type={type}
      className={cn("inline-flex shrink-0 items-center justify-center rounded-md font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0", variants[variant], sizes[size], className)}
      {...p} />
  );
});
