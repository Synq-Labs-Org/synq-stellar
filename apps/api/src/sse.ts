import type { ServerResponse } from "node:http";
import { API_SECURITY_HEADERS } from "@sync-stellar/schemas/headers";
import { publicError } from "./errors.ts";

export interface StreamOptions {
  readonly response: ServerResponse;
  readonly subscribe: (signal: AbortSignal) => AsyncGenerator<{ readonly seq: string; readonly erasure?: true }, void, void>;
  /** Throws when the session or the membership is gone. */
  readonly recheck: () => Promise<void>;
  readonly expiresAt: Date;
  readonly heartbeatMs: number;
  readonly drainTimeoutMs: number;
  readonly onFailure: (error: unknown) => void;
}

/** Runs one stream until the client leaves, access ends or the client stops reading. Returns a stop function. */
export function startStream(options: StreamOptions): { stop: (code?: string) => void; done: Promise<void> } {
  const { response, heartbeatMs } = options;
  const abort = new AbortController();
  let stopped = false;

  const stop = (code?: string): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(expiry);
    abort.abort();
    // A client that is not reading cannot be told anything: drop it, it resumes from its last event ID.
    if (response.writableNeedDrain) return void response.destroy();
    if (code && !response.writableEnded) response.write(`event: end\ndata: ${JSON.stringify({ code })}\n\n`);
    response.end();
  };
  const fail = (error: unknown): void => {
    const { code } = publicError(error);
    if (code === "INTERNAL") options.onFailure(error);
    stop(code);
  };
  const expired = (): boolean => Date.now() >= options.expiresAt.getTime();
  response.writeHead(200, {
    ...API_SECURITY_HEADERS,
    "content-type": "text/event-stream; charset=utf-8",
    "x-accel-buffering": "no",
  });
  response.write("retry: 3000\n\n");
  response.on("close", () => stop());
  response.on("error", () => stop());

  let checking = false;
  const heartbeat = setInterval(() => {
    if (checking) return;
    checking = true;
    options.recheck()
      .then(() => { if (!stopped && !response.writableNeedDrain) response.write(": heartbeat\n\n"); })
      .catch(fail)
      .finally(() => { checking = false; });
  }, heartbeatMs);
  const expiry = setTimeout(() => stop("SESSION_EXPIRED"), Math.min(Math.max(0, options.expiresAt.getTime() - Date.now()), 2 ** 31 - 1));

  const drained = (): Promise<boolean> => new Promise((resolve) => {
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      response.off("drain", onDrain);
      abort.signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onDrain = (): void => finish(true);
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(false), options.drainTimeoutMs);
    response.once("drain", onDrain);
    abort.signal.addEventListener("abort", onAbort, { once: true });
  });

  const run = async (): Promise<void> => {
    try {
      // The generator is pulled only when the socket can take more, so a slow reader holds back the database reads.
      for await (const event of options.subscribe(abort.signal)) {
        if (stopped) return;
        if (expired()) return stop("SESSION_EXPIRED");
        // Checked after the event was read, so nothing written after a sign-out or removal can be sent.
        await options.recheck();
        if (stopped) return;
        // A message whose words were erased has no id of its own on the stream, so it moves no cursor, and an app that
        // does not know the name ignores it.
        const { erasure, ...sent } = event;
        const head = erasure ? "event: erased" : `id: ${event.seq}`;
        if (!response.write(`${head}\ndata: ${JSON.stringify(sent)}\n\n`) && !(await drained())) {
          response.destroy();
          return stop();
        }
      }
      stop();
    } catch (error) {
      fail(error);
    }
  };
  return { stop, done: run() };
}
