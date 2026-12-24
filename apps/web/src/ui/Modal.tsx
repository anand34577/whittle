import { useEffect, useRef } from "react";
import { useApp } from "../state/store";
import { Icon } from "./icons";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab stays inside the dialog instead of walking into the page behind it. */
export function trapTab(e: React.KeyboardEvent, box: HTMLElement | null) {
  if (e.key !== "Tab" || !box) return;
  const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
  const [first, last] = [items[0], items[items.length - 1]];
  if (!first || !last) return;
  if (e.shiftKey && (document.activeElement === first || document.activeElement === box)) (e.preventDefault(), last.focus());
  else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
}

/** On close, focus goes back to where it was before the dialog opened (audit UI-2). */
export function useFocusReturn() {
  const before = useRef<Element | null>(null);
  // Read while rendering: a field with autoFocus takes the focus before any effect runs.
  before.current ??= document.activeElement;
  useEffect(() => () => {
    const el = before.current;
    if (el instanceof HTMLElement && document.contains(el)) el.focus();
  }, []);
}

export function Modal({ title, children, wide, onClose }: { title: string; children: React.ReactNode; wide?: boolean; onClose?: () => void }) {
  const close = onClose ?? (() => useApp.setState({ panel: null }));
  const box = useRef<HTMLDivElement>(null);
  useFocusReturn();
  useEffect(() => {
    if (box.current && !box.current.contains(document.activeElement)) box.current.focus();
  }, []);
  return (
    <div className="scrim" onMouseDown={close}>
      <div
        ref={box}
        className={`modal ${wide ? "modal--wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
          trapTab(e, box.current);
          e.stopPropagation();
        }}
      >
        <header className="modal__head">
          <h2>{title}</h2>
          <button className="iconbtn" onClick={close} aria-label="Close">
            <Icon name="close" size={18} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
