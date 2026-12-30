/**
 * The stand-in for the outside of the app, set per story with `parameters.world`: the server (fetch and the event
 * stream), the passkey prompt, the clock, the clipboard and the browser's storage. Only the outermost edge is replaced:
 * the app's own parsing and checks run as they do in the app.
 */
import { action } from "storybook/actions";
import { onlyInTheBook } from "./guard.ts";

export interface Asked {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  /** The idempotency key, the same when the app asks again about the same request. */
  key: string | null;
  headers: Headers;
}
export type Reply = readonly [pattern: RegExp, answer: (asked: Asked) => Response | Promise<Response>];

/** `signs`: an assertion of no value. `refused` and `cancelled`: the browser's own error. `waits`: the prompt stays open. */
export type Passkey = "signs" | "refused" | "cancelled" | "waits" | "unsupported";

export interface World {
  replies?: readonly Reply[];
  passkey?: Passkey;
  /** The address the component reads, such as `#/wallet/send`. */
  hash?: string;
  local?: Record<string, string>;
  session?: Record<string, string>;
  offline?: boolean;
  /** The time the story runs at, so that countdowns and expiry read the same every time. */
  now?: string | number;
  clipboard?: "works" | "refused";
}
export type Network = "normal" | "slow" | "failing";

/** What the component asked for and did, for a story's `play` to check. Emptied before each story. */
export const asked: Asked[] = [];
export const unanswered: string[] = [];
export const prompts: { kind: "create" | "get"; options: unknown }[] = [];
export const copied: string[] = [];

const API = /^\/(v1|healthz|readyz|\.well-known)(\/|$)/;
const wait = (ms: number, signal?: AbortSignal | null): Promise<void> => new Promise((done, fail) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); fail(new DOMException("Aborted", "AbortError")); });
});
const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

function credentials(mode: Passkey): CredentialsContainer {
  const prompt = (kind: "create" | "get", options: unknown): Promise<Credential | null> => {
    prompts.push({ kind, options });
    action(`passkey.${kind}`)(mode);
    if (mode === "waits") return new Promise(() => {});
    if (mode === "refused") return Promise.reject(new DOMException("The user refused.", "NotAllowedError"));
    if (mode === "cancelled") return Promise.resolve(null);
    return Promise.resolve({
      id: "AQI", type: "public-key", rawId: new Uint8Array([1, 2]).buffer,
      response: {
        clientDataJSON: bytes("made-up"), authenticatorData: bytes("made-up"), signature: bytes("made-up"), attestationObject: bytes("made-up"),
      },
    } as unknown as Credential);
  };
  return {
    get: (options?: CredentialRequestOptions) => prompt("get", options),
    create: (options?: CredentialCreationOptions) => prompt("create", options),
    store: () => Promise.reject(new Error("not used")), preventSilentAccess: () => Promise.resolve(),
  } as CredentialsContainer;
}

/** Sets the world up and returns what puts the browser back. */
export function enter(world: World, network: Network): () => void {
  onlyInTheBook("This server, passkey and clock");
  const undo: (() => void)[] = [];
  const replace = (target: object, name: string, value: unknown): void => {
    const own = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { configurable: true, writable: true, value });
    undo.push(() => { if (own) Object.defineProperty(target, name, own); else delete (target as Record<string, unknown>)[name]; });
  };
  asked.length = unanswered.length = prompts.length = copied.length = 0;

  const real = window.fetch.bind(window);
  replace(window, "fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    // An outside address (the public node the app reads the ledger from) is answered by the story or not at all.
    const outside = url.origin !== location.origin && url.protocol !== "data:" && url.protocol !== "blob:";
    if (!outside && !API.test(url.pathname)) return real(input, init);
    const headers = new Headers(init?.headers);
    const request: Asked = {
      method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, headers, key: headers.get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body,
    };
    asked.push(request);
    if (request.method !== "GET") action(`${request.method} ${request.path}`)(request.body);
    if (network !== "normal") await wait(network === "slow" ? 2500 : 300, init?.signal);
    if (network === "failing") throw new TypeError("Failed to fetch");
    const found = world.replies?.find(([pattern]) => pattern.test(outside ? url.href : url.pathname));
    if (found) return found[1](request);
    if (outside) throw new TypeError("The component book calls nothing outside this computer.");
    unanswered.push(`${request.method} ${url.pathname}`);
    return new Response(JSON.stringify({ error: { code: "CAPABILITY_UNAVAILABLE", requestId: "example" } }), { status: 503 });
  });

  replace(navigator, "credentials", credentials(world.passkey ?? "signs"));
  if (world.passkey === "unsupported") replace(window, "PublicKeyCredential", undefined);
  replace(navigator, "clipboard", {
    writeText: (text: string) => {
      if (world.clipboard === "refused") return Promise.reject(new DOMException("Refused", "NotAllowedError"));
      copied.push(text);
      action("clipboard.writeText")(text);
      return Promise.resolve();
    },
  });
  if (world.offline) replace(navigator, "onLine", false);

  if (world.now !== undefined) {
    const Real = Date;
    const offset = new Real(world.now).getTime() - Real.now();
    class Shifted extends Real {
      constructor(...parts: unknown[]) {
        super(...(parts.length ? parts : [Real.now() + offset]) as [number]);
      }
      static override now(): number { return Real.now() + offset; }
    }
    replace(globalThis, "Date", Shifted);
  }

  localStorage.clear();
  sessionStorage.clear();
  for (const [name, value] of Object.entries(world.local ?? {})) localStorage.setItem(name, value);
  for (const [name, value] of Object.entries(world.session ?? {})) sessionStorage.setItem(name, value);
  history.replaceState(null, "", `${location.pathname}${location.search}${world.hash ?? ""}`);

  return () => {
    for (const restore of undo.reverse()) restore();
    history.replaceState(null, "", location.pathname + location.search);
  };
}
