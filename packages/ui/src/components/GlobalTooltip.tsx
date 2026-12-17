import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface TipState {
  text: string;
  rect: DOMRect;
}

/**
 * Global viewport-aware tooltip rendered into document.body via Portal.
 * Automatically flips below when near the topbar and clamps horizontally within viewport bounds.
 */
export default function GlobalTooltip() {
  const [tip, setTip] = useState<TipState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({ left: 0, top: 0, ready: false });
  const tipRef = useRef<HTMLDivElement>(null);
  const activeElRef = useRef<Element | null>(null);

  useEffect(() => {
    const findTarget = (node: EventTarget | null): Element | null => {
      if (!(node instanceof Element)) return null;
      return node.closest('[data-tooltip]');
    };

    const show = (el: Element) => {
      const text = el.getAttribute('data-tooltip')?.trim();
      if (!text) return;
      activeElRef.current = el;
      setPos(p => ({ ...p, ready: false }));
      setTip({ text, rect: el.getBoundingClientRect() });
    };

    const hide = () => {
      activeElRef.current = null;
      setTip(null);
    };

    const onMouseOver = (e: MouseEvent) => {
      const target = findTarget(e.target);
      if (target) {
        if (target !== activeElRef.current) show(target);
      } else if (activeElRef.current) {
        hide();
      }
    };

    const onMouseOut = (e: MouseEvent) => {
      if (!activeElRef.current) return;
      const next = findTarget(e.relatedTarget);
      if (next !== activeElRef.current) hide();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = findTarget(e.target);
      if (target) show(target);
    };

    const onFocusOut = () => hide();
    const onScrollOrDown = () => hide();

    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    window.addEventListener('scroll', onScrollOrDown, true);
    window.addEventListener('mousedown', onScrollOrDown, true);
    window.addEventListener('resize', onScrollOrDown);

    return () => {
      document.removeEventListener('mouseover', onMouseOver, true);
      document.removeEventListener('mouseout', onMouseOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      window.removeEventListener('scroll', onScrollOrDown, true);
      window.removeEventListener('mousedown', onScrollOrDown, true);
      window.removeEventListener('resize', onScrollOrDown);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !tipRef.current) return;
    const box = tipRef.current.getBoundingClientRect();
    const margin = 10;
    const gap = 8;
    const topSafeLimit = 72; // Stay clear of the 64px topbar

    // Horizontal: center on trigger, clamped inside viewport
    let left = tip.rect.left + tip.rect.width / 2 - box.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin));

    // Vertical: prefer above unless it would collide with topbar / top edge -> flip below
    let top = tip.rect.top - box.height - gap;
    if (top < topSafeLimit || tip.rect.top < topSafeLimit + 10) {
      top = tip.rect.bottom + gap;
    }
    if (top + box.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - box.height - margin);
    }

    setPos({ left: Math.round(left), top: Math.round(top), ready: true });
  }, [tip]);

  if (!tip) return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      className="dispatch-portal-tooltip"
      style={{
        left: pos.left,
        top: pos.top,
        opacity: pos.ready ? 1 : 0,
      }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
