import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import { FiChevronLeft, FiChevronRight } from 'react-icons/fi';
import clsx from 'clsx';
import styles from './BoardScroller.module.css';

// A wide board (a table with more columns than the screen has room for) in a frame of its own:
//
// - The frame is at most one screen tall and scrolls inside, so its header row stays in view and its
//   horizontal scrollbar is always on screen — never at the bottom of a page of rows.
// - The page still scrolls first: turning the wheel over the board moves the page until the board
//   fills the screen, and only then the rows. Going back up, the rows return to the top first, then
//   the page. It reads as one scroll.
// - Sideways: the scrollbar, a shift+wheel or trackpad swipe, the ‹ › buttons on the edges (shown only
//   when there is more that way), dragging the header row, and ←/→ on a focused row.
// - ↑/↓ on a focused row moves to the row above or below; Enter opens it (the row's own handler).
//
// The frame reports where it stands as data attributes, for the table's own styles to answer
// (a shadow under the header once rows pass beneath it, beside a pinned column once columns do):
//   data-x      scrolled sideways from the start
//   data-y      scrolled down from the first row
//   data-left   there is more to the left
//   data-right  there is more to the right
export interface BoardScrollerProps {
  children: ReactNode;
  // A bar above the rows (how many, a legend) and one below (paging): part of the frame, never scrolled.
  head?: ReactNode;
  foot?: ReactNode;
  // A new answer is on its way: the rows dim.
  busy?: boolean;
  // When this changes (the page of results), the rows go back to the first one.
  resetKey?: unknown;
  className?: string;
  label?: string;
}

const LINE = 16;

// The element the page scrolls in: the nearest ancestor that scrolls vertically.
function scrollParentOf(node: HTMLElement): HTMLElement {
  let el = node.parentElement;
  while (el && el !== document.body) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return el;
    el = el.parentElement;
  }
  return (document.scrollingElement as HTMLElement) ?? document.documentElement;
}

const set = (el: HTMLElement, name: string, on: boolean) => {
  if (on) el.setAttribute(name, 'true');
  else el.removeAttribute(name);
};

export function BoardScroller({ children, head, foot, busy, resetKey, className, label }: BoardScrollerProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const parentRef = useRef<HTMLElement | null>(null);
  const frameReq = useRef(0);

  // Where the rows stand, written straight onto the frame (no render per scroll event).
  const measure = useCallback(() => {
    cancelAnimationFrame(frameReq.current);
    frameReq.current = requestAnimationFrame(() => {
      const frame = frameRef.current;
      const body = bodyRef.current;
      const viewport = viewportRef.current;
      const parent = parentRef.current;
      if (!frame || !body || !viewport || !parent) return;
      const { scrollLeft, scrollTop, scrollWidth, clientWidth } = viewport;
      const maxX = scrollWidth - clientWidth;
      // A few pixels' grace: a smooth scroll can come to rest a fraction short of the end.
      set(frame, 'data-x', scrollLeft > 4);
      set(frame, 'data-y', scrollTop > 1);
      set(frame, 'data-left', scrollLeft > 4);
      set(frame, 'data-right', maxX - scrollLeft > 4);
      // The ‹ › buttons sit halfway down the part of the rows that is on screen, wherever the page is.
      const box = body.getBoundingClientRect();
      const port = parent === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : parent.getBoundingClientRect();
      const top = Math.max(box.top, port.top);
      const bottom = Math.min(box.bottom, port.bottom);
      if (bottom - top > 72) body.style.setProperty('--pan-y', `${Math.round((top + bottom) / 2 - box.top)}px`);
    });
  }, []);

  // The frame is as tall as the screen the page scrolls in allows, less the page's own bottom margin.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const parent = scrollParentOf(frame);
    parentRef.current = parent;
    const fit = () => {
      const height = parent === document.scrollingElement ? window.innerHeight : parent.clientHeight;
      if (height <= 0) return; // the board is out of sight (another tab is on show)
      const padBottom = parseFloat(getComputedStyle(parent).paddingBottom) || 0;
      frame.style.setProperty('--board-h', `${Math.max(360, Math.round(height - padBottom - 12))}px`);
      // How wide the columns pinned to either edge are, so the buttons and the fade sit beside them.
      const heads = viewportRef.current?.querySelectorAll<HTMLElement>('thead th');
      const first = heads?.[0];
      const last = heads?.[heads.length - 1];
      const pinned = (th: HTMLElement | undefined, side: 'left' | 'right') =>
        th && th.offsetWidth > 0 && getComputedStyle(th)[side] !== 'auto' ? th.offsetWidth : 0;
      bodyRef.current?.style.setProperty('--pin-left', `${pinned(first, 'left')}px`);
      bodyRef.current?.style.setProperty('--pin-right', `${pinned(last, 'right')}px`);
      measure();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(parent);
    if (viewportRef.current) observer.observe(viewportRef.current);
    const table = viewportRef.current?.firstElementChild;
    if (table) observer.observe(table);
    const target: HTMLElement | Window = parent === document.scrollingElement ? window : parent;
    target.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', fit);
    return () => {
      observer.disconnect();
      target.removeEventListener('scroll', measure);
      window.removeEventListener('resize', fit);
      cancelAnimationFrame(frameReq.current);
    };
  }, [measure]);

  // The wheel moves the page before the rows, going down; going up, the browser's own chaining
  // already returns the rows to the top before the page moves.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || e.deltaY <= 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const parent = parentRef.current;
      if (!parent) return;
      const room = parent.scrollHeight - parent.clientHeight - parent.scrollTop;
      if (room < 1) return;
      const delta = e.deltaMode === 1 ? e.deltaY * LINE : e.deltaMode === 2 ? e.deltaY * parent.clientHeight : e.deltaY;
      e.preventDefault();
      parent.scrollTop += Math.min(room, delta);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, []);

  // A new page of results starts at its first row (the columns stay where the viewer left them).
  const firstReset = useRef(true);
  useEffect(() => {
    if (firstReset.current) {
      firstReset.current = false;
      return;
    }
    viewportRef.current?.scrollTo({ top: 0 });
  }, [resetKey]);

  // One step sideways: most of what is on screen, less the pinned first column.
  const pan = (direction: 1 | -1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const pinned = (viewport.querySelector('thead th') as HTMLElement | null)?.offsetWidth ?? 0;
    const step = Math.max(160, (viewport.clientWidth - pinned) * 0.75);
    viewport.scrollBy({ left: direction * step, behavior: 'smooth' });
  };

  // ↑/↓ move between rows, ←/→ move the columns — only from a row itself, never from a control in it.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = e.target as HTMLElement;
    if (row.tagName !== 'TR' || e.altKey || e.ctrlKey || e.metaKey) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rows = Array.from(viewport.querySelectorAll<HTMLElement>('tbody tr[tabindex]'));
      const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
      e.preventDefault();
      if (next) {
        next.focus({ preventScroll: true });
        next.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      viewport.scrollBy({ left: e.key === 'ArrowRight' ? 180 : -180, behavior: 'smooth' });
    }
  };

  // Dragging the header row moves the columns (a mouse only — a finger already pans the board). A press on a
  // column's sort button still sorts; it becomes a drag only once the mouse has moved, and then it doesn't sort.
  const drag = useRef<{ x: number; left: number; id: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    const target = e.target as HTMLElement;
    if (!viewport || e.pointerType !== 'mouse' || e.button !== 0) return;
    if (!target.closest('thead') || target.closest('a, input, select, label')) return;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    drag.current = { x: e.clientX, left: viewport.scrollLeft, id: e.pointerId, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    const state = drag.current;
    if (!viewport || !state || state.id !== e.pointerId) return;
    const dx = e.clientX - state.x;
    if (!state.moved) {
      if (Math.abs(dx) < 4) return;
      state.moved = true;
      viewport.setPointerCapture(e.pointerId);
      frameRef.current?.setAttribute('data-dragging', 'true');
    }
    viewport.scrollLeft = state.left - dx;
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.id !== e.pointerId) return;
    drag.current = null;
    if (!state.moved) return;
    dragged.current = true;
    window.setTimeout(() => (dragged.current = false), 0);
    frameRef.current?.removeAttribute('data-dragging');
    viewportRef.current?.releasePointerCapture?.(e.pointerId);
  };
  // The click that ends a drag is not a click on what it started on.
  const onClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (!dragged.current) return;
    dragged.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div ref={frameRef} className={clsx(styles.frame, className)}>
      {head && <div className={styles.head}>{head}</div>}
      <div ref={bodyRef} className={styles.body}>
        <div
          ref={viewportRef}
          className={styles.viewport}
          aria-busy={busy}
          aria-label={label}
          role={label ? 'region' : undefined}
          onScroll={measure}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClickCapture={onClickCapture}
        >
          {children}
        </div>
        <button
          type="button"
          tabIndex={-1}
          className={clsx(styles.pan, styles.panLeft)}
          aria-label="Scroll left to earlier columns"
          title="Earlier columns"
          onClick={() => pan(-1)}
        >
          <FiChevronLeft aria-hidden />
        </button>
        <button
          type="button"
          tabIndex={-1}
          className={clsx(styles.pan, styles.panRight)}
          aria-label="Scroll right to more columns"
          title="More columns"
          onClick={() => pan(1)}
        >
          <FiChevronRight aria-hidden />
        </button>
        <span className={styles.fade} aria-hidden />
      </div>
      {foot && <div className={styles.foot}>{foot}</div>}
    </div>
  );
}
