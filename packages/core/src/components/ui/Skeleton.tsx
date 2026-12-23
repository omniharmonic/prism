import { cn } from "../../lib/cn";

interface SkeletonProps {
  width?: string | number;
  height?: string | number;
  rounded?: boolean;
  className?: string;
}

/** One grey bar standing in for content on its way (`.prism-skeleton`, shell.css). Decorative: the surface around it says what is loading. */
export function Skeleton({ width, height = 16, rounded, className }: SkeletonProps) {
  return (
    <div
      aria-hidden="true"
      className={cn("prism-skeleton", className)}
      style={{
        width: typeof width === "number" ? `${width}px` : width,
        height: typeof height === "number" ? `${height}px` : height,
        borderRadius: rounded ? 999 : undefined,
      }}
    />
  );
}

const WIDTHS = ["72%", "88%", "56%", "80%", "64%"];

/**
 * A list or a panel that is loading: grey rows where the rows will be. `label` is what a screen reader
 * hears ("Loading tasks…"). The rows arrive after a short wait (`.prism-loading`), so an answer that is
 * quick shows no flash of a loading state at all.
 */
export function LoadingRows({ label, rows = 3, icons = false, className }: { label: string; rows?: number; icons?: boolean; className?: string }) {
  return (
    <div role="status" className={cn("prism-loading", className)}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="prism-loading-row" aria-hidden="true">
          {icons && <Skeleton width={16} height={16} />}
          <Skeleton width={WIDTHS[i % WIDTHS.length]} height={12} />
        </div>
      ))}
    </div>
  );
}

/** A page that is loading: a title and a paragraph in the page's own column, so the text replaces them in place. */
export function PageSkeleton({ label = "Loading page…" }: { label?: string }) {
  return (
    <div role="status" className="prism-loading prism-page-skeleton">
      <span className="sr-only">{label}</span>
      <div aria-hidden="true">
        <Skeleton className="prism-page-skeleton-title" width="46%" height={36} />
        {["100%", "94%", "98%", "62%"].map((width) => <Skeleton key={width} width={width} height={14} />)}
      </div>
    </div>
  );
}
