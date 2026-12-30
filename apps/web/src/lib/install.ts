/** Putting Sync on a phone's home screen. Android and desktop Chrome offer it themselves; an iPhone is shown the two taps. */

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallWay = "prompt" | "iphone" | "installed" | "none";

let prompt: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

if (typeof window !== "undefined") {
  // The browser offers it once, early: it is kept until the person asks.
  addEventListener("beforeinstallprompt", (event) => { event.preventDefault(); prompt = event as InstallPrompt; changed(); });
  addEventListener("appinstalled", () => { prompt = null; changed(); });
}

export function installWay(on: { standalone: boolean; agent: string; touches: number; offered: boolean }): InstallWay {
  if (on.standalone) return "installed";
  if (on.offered) return "prompt";
  // An iPad says it is a Mac, and is told apart by its touch screen.
  return /iPhone|iPad|iPod/.test(on.agent) || (/Macintosh/.test(on.agent) && on.touches > 1) ? "iphone" : "none";
}

export const currentInstallWay = (): InstallWay => installWay({
  // Not every place the page is drawn has `matchMedia` (lib/media.ts).
  standalone: (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) || (navigator as { standalone?: boolean }).standalone === true,
  agent: navigator.userAgent, touches: navigator.maxTouchPoints, offered: prompt !== null,
});

export function watchInstall(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True when the person said yes to the browser's own question. */
export async function askToInstall(): Promise<boolean> {
  const asked = prompt;
  if (!asked) return false;
  prompt = null;
  await asked.prompt();
  const accepted = (await asked.userChoice).outcome === "accepted";
  changed();
  return accepted;
}
