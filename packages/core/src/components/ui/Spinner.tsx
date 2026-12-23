import { cn } from "../../lib/cn";

interface SpinnerProps {
  size?: number;
  /** The colour of the arc; inside a filled button that is the label's ("currentColor"). */
  color?: string;
  className?: string;
}

export function Spinner({ size = 20, color = "var(--text-secondary)", className }: SpinnerProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={cn("animate-spin", className)}
      style={{ color }}
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        className="opacity-25"
      />
      <path
        d="M12 2a10 10 0 0 1 10 10"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        className="opacity-75"
      />
    </svg>
  );
}
