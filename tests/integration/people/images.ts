/** Small files of each accepted kind, built by hand, for the photo checks. */
import { crc32, deflateSync } from "node:zlib";

const chunk = (kind: string, data: Buffer): Buffer => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(kind, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

export function png(width = 256, height = 256, extra: Buffer[] = []): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  // Only the header states the size, so a huge one costs nothing to build.
  const pixels = deflateSync(Buffer.alloc(257 * 256));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), ...extra, chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

export const textChunk = (text: string): Buffer => chunk("tEXt", Buffer.from(`Comment\0${text}`, "latin1"));

export function jpeg(width = 256, height = 256): Buffer {
  const frame = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), frame, Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0x56, 0x78, 0xff, 0xd9])]);
}

export function webp(width = 256, height = 256): Buffer {
  const data = Buffer.alloc(14);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  const out = Buffer.alloc(20 + data.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WEBPVP8L", 8);
  out.writeUInt32LE(data.length, 16);
  data.copy(out, 20);
  return out;
}

/** A PNG chunk of any kind, to be put between the header and the pixels. */
export const pngChunk = (kind: string, data: Buffer): Buffer => chunk(kind, data);

/** A JPEG segment of any marker. */
export const segment = (marker: number, data: Buffer): Buffer => {
  const out = Buffer.alloc(4 + data.length);
  out.set([0xff, marker], 0);
  out.writeUInt16BE(data.length + 2, 2);
  data.copy(out, 4);
  return out;
};

/** A WebP with one more chunk after the picture. */
export function webpWith(kind: string, data: Buffer): Buffer {
  const extra = Buffer.alloc(8 + data.length + (data.length & 1));
  extra.write(kind, 0, "latin1");
  extra.writeUInt32LE(data.length, 4);
  data.copy(extra, 8);
  const out = Buffer.concat([webp(), extra]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}
