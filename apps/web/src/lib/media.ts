import { useSyncExternalStore } from "react";

const query = "(max-width: 900px)";

/** A phone, or a window as narrow as one. */
export function useNarrow(): boolean {
  return useSyncExternalStore((listener) => {
    if (typeof matchMedia !== "function") return () => {};
    const media = matchMedia(query);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, () => typeof matchMedia === "function" && matchMedia(query).matches, () => false);
}

const reducedMotion = "(prefers-reduced-motion: reduce)";

/** Whether the person has asked for less motion. */
export function useStill(): boolean {
  return useSyncExternalStore((listener) => {
    if (typeof matchMedia !== "function") return () => {};
    const media = matchMedia(reducedMotion);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, () => typeof matchMedia === "function" && matchMedia(reducedMotion).matches, () => false);
}
