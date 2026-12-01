"use client";
import { useCallback, useLayoutEffect, useRef } from "react";
import { AT_END_PX, rememberScroll, scrollMemory } from "@/app/scroll-memory";

const STARTWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

const atEnd = (element: HTMLElement) =>
  element.scrollHeight - element.clientHeight - element.scrollTop <= AT_END_PX;

const editing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

// Keeps a transcript at its end while the reader is there. Only the reader's own wheel, finger or
// keys take it away from the end, and reaching the end again resumes following. A change in size
// never counts as the reader leaving: Safari moves the position when a streamed reply is replaced
// by a shorter final entry, and the next output can land before it reports that move.
// A pane that comes back, after another run was shown, returns a reader who had scrolled up to
// where they were.
export function useScrollFollow(sessionId: string) {
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const toEnd = useCallback(() => {
    const element = viewport.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);
  const keep = useCallback(() => {
    if (following.current) toEnd();
  }, [toEnd]);
  const jumpToEnd = useCallback(() => {
    following.current = true;
    toEnd();
  }, [toEnd]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const saved = scrollMemory.get(sessionId);
    following.current = saved === undefined;
    if (saved !== undefined) element.scrollTop = saved;
    const leave = () => {
      following.current = false;
    };
    // The viewport for its own height, its content for the transcript's.
    const resize = new ResizeObserver(keep);
    for (const box of [element, ...Array.from(element.children)]) resize.observe(box);
    let touchY: number | null = null;
    const onScroll = () => {
      if (atEnd(element)) following.current = true;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) leave();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const startward = STARTWARD_KEYS.has(event.key) || (event.key === " " && event.shiftKey);
      if (startward && !editing(event.target)) leave();
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y === undefined) return;
      if (touchY !== null && y > touchY) leave();
      touchY = y;
    };
    // A finger that drifts toward the start without scrolling, as in a tap, leaves the reader at the
    // end, so the touch's end follows again there. Safari sends that end only to the touched element,
    // which streamed output may have replaced, so it is heard on the element itself.
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
      const target = event.target;
      if (!target) return;
      const onEnd = () => {
        target.removeEventListener("touchend", onEnd);
        target.removeEventListener("touchcancel", onEnd);
        touchY = null;
        if (atEnd(element)) jumpToEnd();
      };
      target.addEventListener("touchend", onEnd, { passive: true });
      target.addEventListener("touchcancel", onEnd, { passive: true });
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("keydown", onKeyDown);
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    return () => {
      resize.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      rememberScroll(scrollMemory, sessionId, {
        top: element.scrollTop,
        max: element.scrollHeight - element.clientHeight,
      });
    };
  }, [sessionId, keep, jumpToEnd]);
  return { viewport, keep, jumpToEnd };
}
