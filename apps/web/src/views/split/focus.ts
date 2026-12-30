import { useEffect, useRef } from "react";

/**
 * A card's buttons go away once they have done their work ("Pay" once it is paid). Where the one that had the focus is
 * gone, the card takes it, so a keyboard stays in its place. `arm` when a button of the card is used.
 */
export function useKeptFocus(working: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const armed = useRef(false);
  useEffect(() => {
    if (!armed.current || working) return;
    const later = setTimeout(() => {
      if (document.activeElement !== document.body || !box.current) return;
      armed.current = false;
      box.current.focus({ preventScroll: true });
    }, 50);
    return () => clearTimeout(later);
  });
  return { box, arm: () => { armed.current = true; } };
}
