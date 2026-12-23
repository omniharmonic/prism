import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Up to this many rows the list is simply rendered; past it, only the rows near the screen are. */
export const WINDOW_THRESHOLD = 300;
/** Rows kept mounted above and below the visible part (a fast scroll must not show blanks). */
const OVERSCAN = 24;
/** The window moves in steps, so most scroll frames change nothing. */
const STEP = 8;

export interface RowWindow {
  windowed: boolean;
  start: number;
  /** Exclusive. */
  end: number;
  rowHeight: number;
  /** Bring row `index` into view (needed for a row that is not mounted). */
  scrollToIndex: (index: number) => void;
}

function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  let s = el?.parentElement ?? null;
  while (s && !/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
  return s;
}

/**
 * Which rows of a list of equally tall rows are near the visible part of its scroller. The list
 * is one of several things in that scroller, so its position is measured, not assumed. The row
 * height is measured too: it differs between a mouse and a touch screen.
 */
export function useRowWindow(list: RefObject<HTMLElement | null>, count: number): RowWindow {
  const windowed = count > WINDOW_THRESHOLD;
  const [rowHeight, setRowHeight] = useState(32);
  const [range, setRange] = useState({ start: 0, end: OVERSCAN * 2 });
  const live = useRef({ rowHeight, count });
  live.current = { rowHeight, count };

  const measure = useCallback(() => {
    const el = list.current;
    const scroller = scrollerOf(el);
    if (!el || !scroller) return;
    const row = el.querySelector<HTMLElement>(".page-tree-row")?.offsetHeight ?? 0;
    if (row > 0 && row !== live.current.rowHeight) setRowHeight(row);
    const h = row || live.current.rowHeight;
    const view = scroller.clientHeight;
    // Not laid out (a closed drawer): keep the rows there are.
    if (!view) return;
    const above = scroller.getBoundingClientRect().top + scroller.clientTop - el.getBoundingClientRect().top;
    const start = Math.max(0, Math.floor((above / h - OVERSCAN) / STEP) * STEP);
    const end = Math.max(OVERSCAN, Math.ceil(((above + view) / h + OVERSCAN) / STEP) * STEP);
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
  }, [list]);

  // After every render: what is above the list can have grown or shrunk.
  useLayoutEffect(() => { if (windowed) measure(); });

  useLayoutEffect(() => {
    if (!windowed) return;
    const scroller = scrollerOf(list.current);
    if (!scroller) return;
    let frame = 0;
    const soon = () => { frame ||= requestAnimationFrame(() => { frame = 0; measure(); }); };
    scroller.addEventListener("scroll", soon, { passive: true });
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(soon);
    sizes?.observe(scroller);
    for (const child of Array.from(scroller.children)) sizes?.observe(child);
    return () => { scroller.removeEventListener("scroll", soon); sizes?.disconnect(); cancelAnimationFrame(frame); };
  }, [windowed, list, measure]);

  const scrollToIndex = useCallback((index: number) => {
    const el = list.current;
    const scroller = scrollerOf(el);
    if (!el || !scroller) return;
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + index * live.current.rowHeight;
    const bottom = top + live.current.rowHeight;
    if (top < 0) scroller.scrollTop += top;
    else if (bottom > scroller.clientHeight) scroller.scrollTop += bottom - scroller.clientHeight;
    measure();
  }, [list, measure]);

  return windowed
    ? { windowed, start: Math.min(range.start, count), end: Math.min(range.end, count), rowHeight, scrollToIndex }
    : { windowed, start: 0, end: count, rowHeight, scrollToIndex };
}
