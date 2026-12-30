/**
 * The pictures that travel inside our emails, made by plain Node from the files in `assets/`.
 *
 * The code picture is our orb with the six digits drawn inside. Everything that does not depend on the code is
 * done once; each email then redraws and refilters only the digits' rectangle and compresses off the main thread.
 * The same code gives the same bytes, so a repeated send keeps the exact body its idempotency key was used with.
 *
 * A picture is never written to disk or the database, never kept by code, and never a reason not to send: every
 * failure here gives `null` and says nothing about why, because an error could carry the code.
 */
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { crc32, deflate, gunzip } from "node:zlib";

export const PICTURE_SIZE = 640;
const DIGIT_WIDTH = 58;
const DIGIT_HEIGHT = 92;
const GAP = 5;
const ROW = PICTURE_SIZE * 3;
const DIGITS_LEFT = (PICTURE_SIZE - 6 * DIGIT_WIDTH - 5 * GAP) >> 1;
const DIGITS_TOP = (PICTURE_SIZE - DIGIT_HEIGHT) >> 1;
// The Paeth filter looks one pixel left and one row up, so one more row and pixel than the digits change.
const LAST_ROW = DIGITS_TOP + DIGIT_HEIGHT;
const FIRST_BYTE = DIGITS_LEFT * 3;
const END_BYTE = (DIGITS_LEFT + 6 * DIGIT_WIDTH + 5 * GAP + 1) * 3;

/**
 * Every code picture is padded to exactly this many bytes, so the size of an email, which mail servers write in
 * their logs, says nothing about its digits. A picture that would not fit is not sent.
 */
export const CODE_PICTURE_BYTES = 200 * 1024;

const unzip = promisify(gunzip);
const compress = promisify(deflate);
const asset = (name: string): Promise<Buffer> => readFile(new URL(`./assets/${name}`, import.meta.url));

interface Prepared {
  readonly pixels: Buffer;
  readonly digits: Buffer;
  /** The orb without digits, already filtered. */
  readonly filtered: Buffer;
}

function filterRows(pixels: Buffer, out: Buffer, firstRow: number, lastRow: number, from: number, to: number): void {
  for (let y = firstRow; y <= lastRow; y++) {
    const at = y * (ROW + 1);
    out[at] = 4; // Paeth
    for (let i = from; i < to; i++) {
      const p = y * ROW + i;
      const a = i > 2 ? pixels[p - 3]! : 0;
      const b = y ? pixels[p - ROW]! : 0;
      const c = i > 2 && y ? pixels[p - ROW - 3]! : 0;
      const q = a + b - c;
      const da = Math.abs(q - a);
      const db = Math.abs(q - b);
      const dc = Math.abs(q - c);
      out[at + 1 + i] = (pixels[p]! - (da <= db && da <= dc ? a : db <= dc ? b : c)) & 255;
    }
  }
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

async function prepare(): Promise<Prepared> {
  const [pixels, digits] = await Promise.all([asset("orb-640.rgb.gz").then((b) => unzip(b)), asset("digits-58x92.a8.gz").then((b) => unzip(b))]);
  if (pixels.length !== ROW * PICTURE_SIZE || digits.length !== DIGIT_WIDTH * 10 * DIGIT_HEIGHT) throw new Error("picture asset has the wrong size");
  const filtered = Buffer.alloc((ROW + 1) * PICTURE_SIZE);
  filterRows(pixels, filtered, 0, PICTURE_SIZE - 1, 0, ROW);
  return { pixels, digits, filtered };
}

let prepared: Promise<Prepared> | undefined;
let still: Promise<Buffer> | undefined;

/** Reads and prepares once. A failed read is tried again the next time. */
function preparedOnce(): Promise<Prepared> {
  prepared ??= prepare().catch((error: unknown) => { prepared = undefined; throw error; });
  return prepared;
}

/** Does the one-time work before the first email needs it. */
export async function preparePictures(): Promise<void> {
  await Promise.all([preparedOnce().catch(() => {}), stillPicture()]);
}

/** The code picture as a PNG of exactly `CODE_PICTURE_BYTES`, or null when it could not be made. */
export async function codePicture(code: string): Promise<Buffer | null> {
  if (!/^[0-9]{6}$/.test(code)) return null;
  try {
    const base = await preparedOnce();
    const pixels = Buffer.from(base.pixels);
    for (let i = 0; i < 6; i++) {
      const digit = code.charCodeAt(i) - 48;
      for (let y = 0; y < DIGIT_HEIGHT; y++) {
        for (let x = 0; x < DIGIT_WIDTH; x++) {
          const alpha = base.digits[y * DIGIT_WIDTH * 10 + digit * DIGIT_WIDTH + x]!;
          if (!alpha) continue;
          const at = ((DIGITS_TOP + y) * PICTURE_SIZE + DIGITS_LEFT + i * (DIGIT_WIDTH + GAP) + x) * 3;
          for (let k = 0; k < 3; k++) pixels[at + k] = Math.round(pixels[at + k]! + ((255 - pixels[at + k]!) * alpha) / 255);
        }
      }
    }
    const filtered = Buffer.from(base.filtered);
    filterRows(pixels, filtered, DIGITS_TOP, LAST_ROW, FIRST_BYTE, END_BYTE);
    const header = Buffer.alloc(13);
    header.writeUInt32BE(PICTURE_SIZE, 0);
    header.writeUInt32BE(PICTURE_SIZE, 4);
    header[8] = 8; // bits per channel
    header[9] = 2; // RGB
    const head = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", await compress(filtered, { level: 7 }))]);
    const end = chunk("IEND", Buffer.alloc(0));
    // A private chunk that viewers skip, holding only zeros.
    const padding = CODE_PICTURE_BYTES - head.length - end.length - 12;
    if (padding < 0) return null;
    return Buffer.concat([head, chunk("paDd", Buffer.alloc(padding)), end]);
  } catch {
    return null;
  }
}

/** The orb without digits, for the notices, or null when it could not be read. */
export function stillPicture(): Promise<Buffer | null> {
  still ??= asset("orb-still.png");
  return still.catch(() => { still = undefined; return null; });
}
