/** A picture is cropped to a square and drawn again here, which leaves its location data behind. */
import { PHOTO_MAX_BYTES, PHOTO_SIZE } from "@sync-stellar/schemas";

/** A larger file is not opened: decoding it could stall the page. */
export const PICK_MAX_BYTES = 15 * 1024 * 1024;

export class PictureRefused extends Error {}

export async function readPicture(file: File): Promise<ImageBitmap> {
  if (file.size > PICK_MAX_BYTES) throw new PictureRefused("That file is too big. Choose a picture under 15 MB.");
  const notOne = new PictureRefused("That file is not a picture this browser can read. Choose a JPEG, PNG or WebP.");
  if (!file.type.startsWith("image/")) throw notOne;
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw notOne;
  }
}

/** `zoom` 1 takes the largest square; `x` and `y` run from 0 (left, top) to 1. */
export interface Crop { zoom: number; x: number; y: number }

export function drawSquare(canvas: HTMLCanvasElement, picture: ImageBitmap, { zoom, x, y }: Crop): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  const side = Math.min(picture.width, picture.height) / zoom;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(picture, (picture.width - side) * x, (picture.height - side) * y, side, side, 0, 0, canvas.width, canvas.height);
}

/**
 * Some browsers add EXIF or a comment to the JPEG a canvas makes, and the server refuses both. Those segments are cut.
 * `binary` is one character per byte.
 */
export function withoutMetadata(binary: string): string {
  if (binary.startsWith("\x89PNG\r\n\x1a\n")) return withoutPngText(binary);
  if (!binary.startsWith("\xff\xd8")) return binary;
  let out = binary.slice(0, 2);
  let at = 2;
  while (at + 4 <= binary.length && binary.charCodeAt(at) === 0xff) {
    const marker = binary.charCodeAt(at + 1);
    // The picture data starts here and is kept whole.
    if (marker === 0xda) break;
    const end = at + 2 + (binary.charCodeAt(at + 2) << 8) + binary.charCodeAt(at + 3);
    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) out += binary.slice(at, end);
    at = end;
  }
  return out + binary.slice(at);
}

/** The same for PNG: its text and EXIF blocks are left out, and every other block is kept with its checksum. */
function withoutPngText(binary: string): string {
  let out = binary.slice(0, 8);
  let at = 8;
  while (at + 12 <= binary.length) {
    const length = (binary.charCodeAt(at) << 24 | binary.charCodeAt(at + 1) << 16 | binary.charCodeAt(at + 2) << 8 | binary.charCodeAt(at + 3)) >>> 0;
    const end = at + 12 + length;
    if (!["tEXt", "zTXt", "iTXt", "eXIf"].includes(binary.slice(at + 4, at + 8))) out += binary.slice(at, end);
    at = end;
  }
  return out + binary.slice(at);
}

/** 256 x 256 JPEG as plain base64, at the best quality that fits. */
export function encodeSquare(picture: ImageBitmap, crop: Crop): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = PHOTO_SIZE;
  drawSquare(canvas, picture, crop);
  for (const quality of [0.9, 0.8, 0.65, 0.5, 0.35]) {
    const data = btoa(withoutMetadata(atob(canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? "")));
    const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    if (data && bytes <= PHOTO_MAX_BYTES) return data;
  }
  throw new PictureRefused("This picture could not be made small enough. Choose another one.");
}
