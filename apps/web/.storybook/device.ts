/** Made-up phones and browsers: what each says about alerts and about adding Sync to a home screen. Each returns the way back. */
import { fn } from "storybook/test";
import { onlyInTheBook } from "./guard.ts";

const replace = (target: object, name: string, value: unknown): (() => void) => {
  const own = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  return () => { if (own) Object.defineProperty(target, name, own); else delete (target as Record<string, unknown>)[name]; };
};
const together = (undo: (() => void)[]) => () => { for (const back of undo.reverse()) back(); };

export const PUSH_ADDRESS = "https://push.example/this-device";

interface Alerts {
  /** What the browser already holds about notifications. */
  permission?: NotificationPermission;
  /** What the person answers when asked; `waits` leaves the question open. */
  answer?: NotificationPermission | "waits";
  /** Whether this browser is already subscribed. */
  subscribed?: boolean;
  /** `false`: a browser with no push at all, such as Safari on an iPhone before Sync is on the home screen. */
  push?: boolean;
  /** The browser cannot subscribe, whatever the person answered. */
  fails?: boolean;
}

export function alertBrowser({ permission = "default", answer = "granted", subscribed = false, push = true, fails = false }: Alerts = {}): () => void {
  onlyInTheBook("This browser's notifications");
  let held = permission;
  let mine = subscribed;
  const subscription = {
    endpoint: PUSH_ADDRESS, getKey: () => new Uint8Array([1, 2, 3]).buffer,
    unsubscribe: async () => { mine = false; return true; },
  };
  const pushManager = {
    getSubscription: async () => (mine ? subscription : null),
    subscribe: async () => { if (fails) throw new Error("no push service"); mine = true; return subscription; },
  };
  const registration = { pushManager };
  return together([
    replace(window, "Notification", {
      get permission() { return held; },
      requestPermission: () => {
        if (answer === "waits") return new Promise<NotificationPermission>(() => {});
        held = answer;
        return Promise.resolve(answer);
      },
    }),
    replace(window, "PushManager", push ? class {} : undefined),
    replace(navigator, "serviceWorker", { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration) }),
  ]);
}

/** `chrome` offers to install by itself (Android and desktop); `other` is a browser that offers nothing. */
export type Phone = "chrome" | "iphone" | "ipad" | "installed" | "other";
const AGENTS: Record<Phone, string> = {
  chrome: "Mozilla/5.0 (Linux; Android 16) Chrome/140.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1",
  // An iPad says it is a Mac.
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15",
  installed: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1",
  other: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
};

/** The browser's own question whether to install, and how often it was put to the person. */
export const installPrompt = fn<() => void>().mockName("browser asks to install");

export function phone(kind: Phone, says: "accepted" | "dismissed" = "accepted"): () => void {
  onlyInTheBook("This phone");
  // Whatever an earlier story left behind is forgotten.
  dispatchEvent(new Event("appinstalled"));
  installPrompt.mockClear();
  const undo = [
    replace(navigator, "userAgent", AGENTS[kind]),
    replace(navigator, "maxTouchPoints", kind === "other" ? 0 : 5),
    replace(navigator, "standalone", kind === "installed"),
  ];
  if (kind === "chrome") {
    dispatchEvent(Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: async () => { installPrompt(); }, userChoice: Promise.resolve({ outcome: says }),
    }));
  }
  return () => { dispatchEvent(new Event("appinstalled")); together(undo)(); };
}
