/**
 * A member's photo. The browser re-encodes it; this accepts only a whole 256 x 256 JPEG, PNG or WebP, told apart by
 * their bytes, with nothing after the image, no EXIF or text blocks and no markup inside.
 */
import type { Pool } from "pg";
import { Refusal } from "@sync-stellar/domain";
import { requireUser } from "./db.ts";
import { announcing } from "./member-events.ts";
import { notFound, PHOTO_VISIBLE, requireId } from "./people.ts";

export const PHOTO_BYTES = 100 * 1024;
const SIZE = 256;
export type PhotoType = "image/jpeg" | "image/png" | "image/webp";
interface Image { type: PhotoType; width: number; height: number }

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Picture and colour chunks. Text, EXIF and anything unknown are refused. */
const PNG_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "bKGD", "hIST", "pHYs", "sPLT", "tIME"]);

/** Chunks up to IEND, which must end the file. */
function png(b: Buffer): Image | null {
  if (!b.subarray(0, 8).equals(PNG)) return null;
  let at = 8, width = 0, height = 0, data = false;
  while (at + 12 <= b.length) {
    const length = b.readUInt32BE(at), kind = b.toString("latin1", at + 4, at + 8), end = at + 12 + length;
    if (end > b.length || !PNG_CHUNKS.has(kind)) return null;
    if (at === 8) {
      if (kind !== "IHDR" || length !== 13) return null;
      width = b.readUInt32BE(at + 8); height = b.readUInt32BE(at + 12);
    }
    data ||= kind === "IDAT";
    if (kind === "IEND") return length === 0 && end === b.length && data ? { type: "image/png", width, height } : null;
    at = end;
  }
  return null;
}

/** EXIF and XMP (APP1), IPTC (APP13) and comments. */
const JPEG_REFUSED = new Set([0xe1, 0xed, 0xfe]);

/** Every segment and scan up to the first end-of-image marker, which must end the file. */
function jpeg(b: Buffer): Image | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2, frame: Image | null = null, scanned = false;
  while (at + 2 <= b.length && b[at] === 0xff) {
    const marker = b[at + 1]!;
    if (marker === 0xd9) return scanned && at + 2 === b.length ? frame : null;
    if (at + 4 > b.length || marker === 0xd8 || JPEG_REFUSED.has(marker)) return null;
    const length = b.readUInt16BE(at + 2);
    if (length < 2 || at + 2 + length > b.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (frame || length < 8) return null;
      frame = { type: "image/jpeg", height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    }
    at += 2 + length;
    if (marker === 0xda) {
      scanned = true;
      // Compressed data runs to the next marker: FF followed by neither a stuffed zero, a restart nor more fill.
      while (at + 1 < b.length && !(b[at] === 0xff && b[at + 1] !== 0 && b[at + 1] !== 0xff && !(b[at + 1]! >= 0xd0 && b[at + 1]! <= 0xd7))) at++;
    }
  }
  return null;
}

const WEBP_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ICCP"]);

/** A RIFF file of exactly the stated size with one picture, which gives the dimensions, and nothing unknown. */
function webp(b: Buffer): Image | null {
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP" || b.readUInt32LE(4) + 8 !== b.length) return null;
  let at = 12, canvas: [number, number] | null = null, picture: [number, number] | null = null;
  while (at + 8 <= b.length) {
    const kind = b.toString("latin1", at, at + 4), length = b.readUInt32LE(at + 4), body = at + 8;
    if (body + length > b.length || !WEBP_CHUNKS.has(kind) || (picture && (kind === "VP8 " || kind === "VP8L"))) return null;
    if (kind === "VP8X" && length >= 10) canvas = [b.readUIntLE(body + 4, 3) + 1, b.readUIntLE(body + 7, 3) + 1];
    if (kind === "VP8 " && length >= 10 && b.readUIntBE(body + 3, 3) === 0x9d012a) picture = [b.readUInt16LE(body + 6) & 0x3fff, b.readUInt16LE(body + 8) & 0x3fff];
    if (kind === "VP8L" && length >= 5 && b[body] === 0x2f) {
      const bits = b.readUInt32LE(body + 1);
      picture = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    // Chunks are padded to an even length.
    at = body + length + (length & 1);
  }
  if (at !== b.length || !picture || (canvas && (canvas[0] !== picture[0] || canvas[1] !== picture[1]))) return null;
  return { type: "image/webp", width: picture[0], height: picture[1] };
}

const MARKUP = /<(?:!doctype|html|script|svg|iframe|body|\?xml)/i;

export function readImage(base64: string): { type: PhotoType; bytes: Buffer } {
  const invalid = new Refusal("PHOTO_INVALID");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw invalid;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > PHOTO_BYTES || bytes.length < 30) throw invalid;
  const image = png(bytes) ?? jpeg(bytes) ?? webp(bytes);
  if (!image || image.width !== SIZE || image.height !== SIZE || MARKUP.test(bytes.toString("latin1"))) throw invalid;
  return { type: image.type, bytes };
}

export async function setPhoto(pool: Pool, userId: string, base64: string): Promise<void> {
  requireUser(userId);
  const { type, bytes } = readImage(base64);
  await announcing(pool, async (client, emit) => {
    await client.query(
      `INSERT INTO user_photos (user_id, type, bytes) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET type = $2, bytes = $3, updated_at = now()`, [userId, type, bytes]);
    await client.query("UPDATE users SET photo_version = photo_version + 1 WHERE id = $1", [userId]);
    emit.changed(userId);
  });
}

export async function removePhoto(pool: Pool, userId: string): Promise<void> {
  requireUser(userId);
  await announcing(pool, async (client, emit) => {
    await client.query("DELETE FROM user_photos WHERE user_id = $1", [userId]);
    emit.changed(userId);
  });
}

export async function getProfile(pool: Pool, userId: string) {
  const { rows } = await pool.query<{ username: string | null; display_name: string; photo: number | null }>(
    `SELECT username, display_name, CASE WHEN EXISTS (SELECT 1 FROM user_photos p WHERE p.user_id = u.id) THEN photo_version END AS photo
       FROM users u WHERE id = $1`, [requireUser(userId)]);
  if (!rows[0]) throw new Refusal("UNAUTHENTICATED");
  return { userId, username: rows[0].username, displayName: rows[0].display_name, photo: rows[0].photo };
}

/** For a signed-in member. A missing photo, a missing member and one who blocked the caller are one answer. */
export async function readPhoto(pool: Pool, viewer: string, personId: string): Promise<{ type: PhotoType; bytes: Buffer }> {
  requireUser(viewer);
  const { rows } = await pool.query<{ type: PhotoType; bytes: Buffer }>(
    `SELECT p.type, p.bytes FROM user_photos p JOIN users u ON u.id = p.user_id
      WHERE u.id = $2 AND ${PHOTO_VISIBLE}`, [viewer, requireId(personId)]);
  if (!rows[0]) throw notFound();
  return rows[0];
}
