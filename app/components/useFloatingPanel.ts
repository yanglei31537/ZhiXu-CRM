"use client";

import { useEffect, useRef, type PointerEvent, type RefObject } from "react";

// A blocked popup still leaves the business form usable. The fallback is
// portalled outside the top bar, without a backdrop, inert content or focus trap.
function place(panel: HTMLElement, left: number, top: number) {
  const caption = document.documentElement.dataset.desktopChrome === "overlay" ? 44 : 0;
  panel.style.left = Math.max(0, Math.min(left, window.innerWidth - panel.offsetWidth)) + "px";
  panel.style.top = Math.max(caption, Math.min(top, window.innerHeight - panel.offsetHeight)) + "px";
  panel.style.right = "auto";
}

export function useFloatingPanel(panel: RefObject<HTMLElement | null>, standalone: boolean | undefined, minimized: boolean) {
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  useEffect(() => {
    const current = panel.current;
    if (standalone || !current || minimized) return;
    current.focus({ preventScroll: true });
    const fit = () => place(current, current.offsetLeft, current.offsetTop);
    const observer = new ResizeObserver(fit);
    observer.observe(current);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, [panel, standalone, minimized]);

  function start(event: PointerEvent<HTMLElement>) {
    if (standalone || !panel.current || !event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    const rect = panel.current.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function move(event: PointerEvent<HTMLElement>) {
    if (!panel.current || drag.current?.pointerId !== event.pointerId) return;
    place(panel.current, event.clientX - drag.current.x, event.clientY - drag.current.y);
  }

  return { onPointerDown: start, onPointerMove: move, onLostPointerCapture: () => { drag.current = null; } };
}
