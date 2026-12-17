import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

// Keep the app feedback layer visible while an editor is open.
export function ModalBackdrop({ close, children }: { close: () => void; children: ReactNode }) {
  const layer = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const root = layer.current!;
    const previous = document.activeElement;
    const title = root.querySelector('h3');
    if (title) {
      title.id ||= id;
      root.querySelector('[role=dialog]')?.setAttribute('aria-labelledby', title.id);
    }
    if (!root.contains(previous)) {
      (
        root.querySelector<HTMLElement>(
          '[data-initial-focus], input:not(:disabled), textarea:not(:disabled), select:not(:disabled)',
        ) ?? root.querySelector<HTMLElement>('.modal-header button')
      )?.focus({ preventScroll: true });
    }
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [id]);
  return (
    <div
      ref={layer}
      className="modal-backdrop"
      onClick={close}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
        } else if (e.key === 'Tab') {
          const controls = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              'input,textarea,select,button,a[href],summary,[tabindex]',
            ),
          ).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
          const first = controls[0],
            last = controls.at(-1);
          if ((e.shiftKey && e.target === first) || (!e.shiftKey && e.target === last)) {
            e.preventDefault();
            (e.shiftKey ? last : first)?.focus();
          }
        }
      }}
    >
      {children}
    </div>
  );
}
