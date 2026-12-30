/** The only way the app talks to the server: same origin, typed by the shared route table, every response parsed. */
import { errorSchema, eventPageSchema, readableEventPageSchema, routes, type RouteBody, type RouteName, type RouteResponse } from "@sync-stellar/schemas";

/** NETWORK: no response. TIMEOUT: a read given up on. UNREACHABLE: something answered, but not the API's contract. */
export type FailureCode = string;

export class ApiFailure extends Error {
  readonly code: FailureCode;
  readonly status: number;
  readonly requestId: string | null;
  readonly field: string | null;
  readonly retryAfterMs: number | null;
  constructor(code: FailureCode, status = 0, requestId: string | null = null, field: string | null = null, retryAfterMs: number | null = null) {
    super(code);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.field = field;
    this.retryAfterMs = retryAfterMs;
  }
  /** True when the server said it refused, which promises that nothing happened. */
  get refused(): boolean {
    return this.status >= 400 && !["INTERNAL", "UNREACHABLE"].includes(this.code) && !this.code.startsWith("IDEMPOTENCY_");
  }
}

export const MAX_READ_RETRIES = 2;
export const RATE_RETRY_MAX_MS = 15_000;

export function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

export interface CallOptions<N extends RouteName> {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: RouteBody<N>;
  /** Idempotency key. Reuse it to ask again about the same request; a new one is made when omitted. */
  key?: string;
  signal?: AbortSignal;
  /** The step to wake for if this is refused RESTORE_NEEDED, where the address names something else. */
  wakeId?: string;
}

export function pathOf(name: RouteName, params: Record<string, string> = {}, query: Record<string, string> = {}): string {
  const path = routes[name].path.replace(/:([A-Za-z]+)/g, (_m, p: string) => encodeURIComponent(params[p] ?? ""));
  const search = new URLSearchParams(query).toString();
  return search ? `${path}?${search}` : path;
}

/** Which passkey a request being prepared now should be for, and the approval that choice sets aside. */
export interface SigningPick {
  credentialId: string;
  /** The group operation prepared before, which must no longer be answerable. */
  replaces?: string;
}
let picked: SigningPick | null = null;

/** Runs `prepare`, and every request it starts at once says which passkey to ask for. The server checks it. */
export function preparingWith<T>(pick: SigningPick | null, prepare: () => T): T {
  picked = pick;
  try {
    return prepare();
  } finally {
    picked = null;
  }
}
export function signingHeaders(): Record<string, string> {
  if (!picked) return {};
  return { "x-sync-passkey": picked.credentialId, ...(picked.replaces ? { "x-sync-replaces": picked.replaces } : {}) };
}

let onSessionLost: () => void = () => {};
export function setSessionLostHandler(handler: () => void): void {
  onSessionLost = handler;
}
export function sessionLost(): void {
  onSessionLost();
}

let onRestoreNeeded: (operationId: string) => void = () => {};
/** A step was refused because data it needs is archived: views/safety offers to wake it. */
export function setRestoreNeededHandler(handler: (operationId: string) => void): void {
  onRestoreNeeded = handler;
}

export async function failureOf(response: Response): Promise<ApiFailure> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
  const parsed = errorSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) return new ApiFailure("UNREACHABLE", response.status, null, null, retryAfterMs);
  const { code, requestId, field } = parsed.data.error;
  return new ApiFailure(code, response.status, requestId, field ?? null, retryAfterMs);
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const READ_LIMIT_MS = 30_000;
/** Preparing and sending simulate, submit and wait for the ledger on the server, which can honestly take over a minute. */
const CHANGE_LIMIT_MS = 150_000;

/**
 * `fetch`, and `answer`'s reading of what came back, under a time limit. A change given up on is an answer that was
 * lost, so it is NETWORK like any other: it may have happened, and is only ever asked about again under the same key.
 * A read (GET only) refused with RATE_LIMITED and a short retry-after waits that long and tries again up to twice.
 */
async function limitedOnce<T>(url: string, init: RequestInit, answer: (response: Response) => Promise<T>): Promise<T> {
  const change = (init.method ?? "GET") !== "GET";
  const limit = new AbortController();
  const caller = init.signal;
  const stop = (): void => limit.abort(caller?.reason);
  caller?.addEventListener("abort", stop);
  if (caller?.aborted) stop();
  let late = false;
  const timer = setTimeout(() => { late = true; limit.abort(); }, change ? CHANGE_LIMIT_MS : READ_LIMIT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: limit.signal });
    } catch (error) {
      if ((error as Error).name === "AbortError") throw error;
      throw new ApiFailure("NETWORK");
    }
    return await answer(response);
  } catch (error) {
    // What the server did say in time stands; only a missing or cut-off answer is put down to the time.
    if (late && !(error instanceof ApiFailure && error.refused)) throw new ApiFailure(change ? "NETWORK" : "TIMEOUT");
    throw error;
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", stop);
  }
}

export async function limited<T>(url: string, init: RequestInit, answer: (response: Response) => Promise<T>): Promise<T> {
  const isRead = (init.method ?? "GET") === "GET";
  for (let attempt = 0; ; attempt++) {
    try {
      return await limitedOnce(url, init, answer);
    } catch (error) {
      if (
        !isRead
        || attempt >= MAX_READ_RETRIES
        || !(error instanceof ApiFailure)
        || error.code !== "RATE_LIMITED"
        || error.retryAfterMs === null
        || error.retryAfterMs > RATE_RETRY_MAX_MS
      ) {
        throw error;
      }
      await sleep(error.retryAfterMs, init.signal);
    }
  }
}

export async function api<N extends RouteName>(name: N, options: CallOptions<N> = {}): Promise<RouteResponse<N>> {
  const route = routes[name];
  const mutation = route.method !== "GET";
  const headers: Record<string, string> = { accept: "application/json" };
  if (mutation) Object.assign(headers, signingHeaders(), { "idempotency-key": options.key ?? crypto.randomUUID() });
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return limited(pathOf(name, options.params, options.query), {
    method: route.method,
    headers,
    credentials: "same-origin",
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, async (response) => {
    if (!response.ok) {
      const failure = await failureOf(response);
      // A failed sign-in attempt is not a lost session.
      if (failure.code === "SESSION_EXPIRED" || (failure.code === "UNAUTHENTICATED" && name !== "authSession")) onSessionLost();
      const asleep = options.wakeId ?? options.params?.id;
      if (failure.code === "RESTORE_NEEDED" && asleep) onRestoreNeeded(asleep);
      throw failure;
    }
    // An older tab keeps reading a group that has events of a kind it does not know.
    const reading: { safeParse(value: unknown): { success: boolean; data?: unknown } } = route.response === eventPageSchema ? readableEventPageSchema : route.response;
    const parsed = reading.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ApiFailure("UNREACHABLE", response.status);
    return parsed.data as RouteResponse<N>;
  });
}
