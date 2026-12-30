/** Fetches one of the prover's files and hands it on only if it is the one this build pins. Kept in the Cache API. */
const CACHE = "sync.private.artifacts";

export interface Pinned { name: string; sha256: string; bytes: number }

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const good = async (data: Uint8Array<ArrayBuffer>, file: Pinned) => hex(await crypto.subtle.digest("SHA-256", data)) === file.sha256;

async function download(url: string, file: Pinned, progress: (part: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok || !response.body) throw new Error("artifact");
  const out = new Uint8Array(file.bytes);
  let at = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > out.length) throw new Error("artifact");
    out.set(value, at);
    at += value.length;
    progress(at / file.bytes);
  }
  if (at !== file.bytes) throw new Error("artifact");
  return out;
}

export async function pinnedFile(base: string, file: Pinned, progress: (part: number) => void = () => {}): Promise<Uint8Array<ArrayBuffer>> {
  const url = `${base}/${file.name}`;
  // No cache (private browsing, no room) only means fetching again.
  const cache = typeof caches === "undefined" ? null : await caches.open(CACHE).catch(() => null);
  const held = await cache?.match(url);
  if (held) {
    const data = new Uint8Array(await held.arrayBuffer());
    if (await good(data, file)) return data;
    await cache!.delete(url);
  }
  const data = await download(url, file, progress);
  if (!await good(data, file)) throw new Error("artifact");
  await cache?.put(url, new Response(data)).catch(() => {});
  return data;
}
