import React from "react";

/** Approved broad prism silhouette with golden-ratio subdivisions inside.
 * The reference informs the interior pattern, not the outer proportions. */
const phi = (1 + Math.sqrt(5)) / 2;
const apex = [16, 3] as const;
const left = [2, 29] as const;
const right = [30, 29] as const;
type Point = readonly [number, number];
const divide = (a: Point, b: Point): Point => [a[0] + (b[0] - a[0]) / phi, a[1] + (b[1] - a[1]) / phi];
const point = (p: Point) => p.map(n => Number(n.toFixed(4))).join(" ");
const d = divide(apex, right);
const e = divide(left, d);
const f = divide(right, e);
const g = divide(d, f);
const h = divide(e, g);
/** ONE colour for every line. The strokes meet and overlap at each corner, so a second hue shows there
 * as a round blob of the wrong colour: the innermost cuts used to be lavender over two blues, and
 * below ~48 px they closed up into a pink smudge in the middle of the mark. This blue is ≥ 3 : 1 on
 * the light and the dark canvas (WCAG 1.4.11). */
export const PRISM_MARK_COLOR = "#6d8bcd";
/** `animated`: the mark draws and undraws itself in a loop (`.prism-mark-loop`, shell.css) — for a screen that is waiting. */
export function PrismMark({ monochrome = false, decorative = false, compact: compactOverride, animated = false, className, ...props }: React.SVGProps<SVGSVGElement> & { monochrome?: boolean; decorative?: boolean; compact?: boolean; animated?: boolean }) {
  const compact = compactOverride ?? (typeof props.width === "number" && props.width <= 32);
  const color = monochrome ? "currentColor" : PRISM_MARK_COLOR;
  // Small sizes keep only the first inner cut: the counters of the last two are under a pixel wide there
  // and fill in. Where they are drawn they are drawn finer, so they stay open.
  const inner = `M${point(d)} ${point(f)}` + (compact ? "" : `M${point(e)} ${point(g)}M${point(f)} ${point(h)}`);
  return <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 34" width={28} height={30}
    role={decorative ? undefined : "img"} aria-label={decorative ? undefined : "Prism — many sources, one workspace"}
    aria-hidden={decorative || undefined} fill="none" className={[animated ? "prism-mark-loop" : "", className ?? ""].join(" ").trim() || undefined} {...props}>
    <g stroke={color} strokeWidth={compact ? 1.6 : 1.15} strokeLinejoin="round" strokeLinecap="round">
      <path pathLength={animated ? 1 : undefined} d={`M${point(apex)} ${point(right)} ${point(left)}Z`} />
      <path pathLength={animated ? 1 : undefined} d={`M${point(left)} ${point(d)}M${point(right)} ${point(e)}`} />
      <path pathLength={animated ? 1 : undefined} strokeWidth={compact ? undefined : 0.8} d={inner} />
    </g>
  </svg>;
}

// Large PWA/maskable exports retain the established safe inset. Tiny native
// icons and the favicon give the optically heavier mark a little more room.
export function PrismAppIcon({ size = 96, compact = size <= 48 }: { size?: number; compact?: boolean }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 96 96" role="img" aria-label="Prism">
    <rect width="96" height="96" rx="21" fill="#22242a" />
    <rect x=".5" y=".5" width="95" height="95" rx="20.5" fill="none" stroke="#ffffff" strokeOpacity=".1" />
    <PrismMark x={compact ? 15 : 19} y={compact ? 12 : 16} width={compact ? 66 : 58} height={compact ? 72 : 64} compact={compact} color="#faf9f6" decorative />
  </svg>;
}
