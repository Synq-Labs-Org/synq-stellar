/** The picture with the code in the orb: what it shows, that a repeat is the same bytes, and that it never holds an email back. */
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32, gunzipSync, inflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODE_PICTURE_BYTES, codePicture, PICTURE_SIZE, stillPicture } from "../src/sign-in/email/picture.ts";
import { resendAdapter } from "../src/sign-in/email/provider.ts";
import { renderEmail } from "../src/sign-in/email/templates.ts";

const asset = (name: string) => gunzipSync(readFileSync(new URL(`../src/sign-in/email/assets/${name}`, import.meta.url)));
const orb = asset("orb-640.rgb.gz");
const glyphs = asset("digits-58x92.a8.gz");
const ROW = PICTURE_SIZE * 3;

/** A PNG reader of the test's own: checks every chunk and undoes the filter. */
function pixelsOf(png: Buffer): { pixels: Buffer; types: string[] } {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const types: string[] = [];
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    expect(png.readUInt32BE(at + 8 + length)).toBe(crc32(png.subarray(at + 4, at + 8 + length)));
    types.push(type);
    if (type === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  expect(raw.length).toBe((ROW + 1) * PICTURE_SIZE);
  const pixels = Buffer.alloc(ROW * PICTURE_SIZE);
  for (let y = 0; y < PICTURE_SIZE; y++) {
    expect(raw[y * (ROW + 1)]).toBe(4);
    for (let i = 0; i < ROW; i++) {
      const a = i > 2 ? pixels[y * ROW + i - 3]! : 0;
      const b = y ? pixels[(y - 1) * ROW + i]! : 0;
      const c = i > 2 && y ? pixels[(y - 1) * ROW + i - 3]! : 0;
      const q = a + b - c;
      const [da, db, dc] = [Math.abs(q - a), Math.abs(q - b), Math.abs(q - c)];
      pixels[y * ROW + i] = (raw[y * (ROW + 1) + 1 + i]! + (da <= db && da <= dc ? a : db <= dc ? b : c)) & 255;
    }
  }
  return { pixels, types };
}

/** Reads the six digits off the picture, and requires everything else to be the untouched orb. */
function readCode(png: Buffer): string {
  const { pixels } = pixelsOf(png);
  const rest = Buffer.from(pixels);
  const left = (PICTURE_SIZE - 6 * 58 - 5 * 5) >> 1;
  const top = (PICTURE_SIZE - 92) >> 1;
  let code = "";
  for (let cell = 0; cell < 6; cell++) {
    const x0 = left + cell * (58 + 5);
    const matches = [...Array(10).keys()].filter((digit) => {
      for (let y = 0; y < 92; y++) {
        for (let x = 0; x < 58; x++) {
          const alpha = glyphs[y * 580 + digit * 58 + x]!;
          const at = ((top + y) * PICTURE_SIZE + x0 + x) * 3;
          for (let k = 0; k < 3; k++) if (pixels[at + k] !== Math.round(orb[at + k]! + ((255 - orb[at + k]!) * alpha) / 255)) return false;
        }
      }
      return true;
    });
    expect(matches).toHaveLength(1);
    code += matches[0];
    for (let y = 0; y < 92; y++) {
      const at = ((top + y) * PICTURE_SIZE + x0) * 3;
      orb.copy(rest, at, at, at + 58 * 3);
    }
  }
  expect(rest.equals(orb)).toBe(true);
  return code;
}

// Both repeated digits, every digit in every place, and codes by chance.
const CODES = [
  "000000", "111111",
  ...Array.from({ length: 10 }, (_, shift) => Array.from({ length: 6 }, (_, i) => (i + shift) % 10).join("")),
  ...Array.from({ length: 30 }, () => String(randomInt(0, 1_000_000)).padStart(6, "0")),
];

afterEach(() => {
  vi.doUnmock("node:fs/promises");
  vi.resetModules();
});

describe("the code picture", () => {
  it("shows exactly the code that the text shows, always at one size, with nothing about it in names", async () => {
    for (const code of CODES) {
      const mail = await renderEmail("CODE", code);
      expect(mail.images).toHaveLength(1);
      const [image] = mail.images;
      expect(readCode(image!.content)).toBe(code);
      expect(mail.text.split("\n\n")[1]).toBe(code);
      expect(mail.text.match(/[0-9]{6}/g)).toEqual([code]);
      expect(mail.html.match(new RegExp(`(?<![#0-9])${code}(?![0-9])`, "g"))).toHaveLength(1);
      expect(image!.content.length).toBe(CODE_PICTURE_BYTES);
      expect([image!.contentId, image!.filename]).toEqual(["sync-code", "sync.png"]);
      expect(mail.subject).toBe("Your Sync verification code");
      expect(mail.text.split(".")[0]).not.toContain(code);
    }
  }, 60_000);

  it("holds only the picture and empty padding", async () => {
    const png = (await codePicture("482913"))!;
    expect(pixelsOf(png).types).toEqual(["IHDR", "IDAT", "paDd", "IEND"]);
    const at = png.indexOf("paDd");
    expect(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)).every((byte) => byte === 0)).toBe(true);
  });

  it("is the same bytes every time, also when made at once or after a restart", async () => {
    const [a, b, other] = await Promise.all([codePicture("040404"), codePicture("040404"), codePicture("777777")]);
    expect(a!.equals(b!)).toBe(true);
    expect(a!.equals(other!)).toBe(false);
    vi.resetModules();
    const again = await import("../src/sign-in/email/picture.ts");
    expect((await again.codePicture("040404"))!.equals(a!)).toBe(true);
  });

  it("makes nothing for anything but six digits", async () => {
    for (const bad of ["", "12345", "1234567", "12345a", "123456\n"]) expect(await codePicture(bad)).toBeNull();
  });

  it("sends the email complete in words when the picture cannot be made, and makes it later", async () => {
    let broken = true;
    vi.resetModules();
    vi.doMock("node:fs/promises", async (original) => {
      const real = await original<typeof import("node:fs/promises")>();
      return { ...real, readFile: (path: URL) => (broken ? Promise.reject(new Error("no file")) : real.readFile(path)) };
    });
    const templates = await import("../src/sign-in/email/templates.ts");
    for (const template of ["CODE", "METHOD_ADDED"] as const) {
      const mail = await templates.renderEmail(template, "482913");
      expect(mail.images).toEqual([]);
      expect(mail.html).not.toContain("cid:");
      expect(mail.text).toContain("No money moves.");
    }
    expect((await templates.renderEmail("CODE", "482913")).text).toContain("482913");
    broken = false;
    expect((await templates.renderEmail("CODE", "482913")).images).toHaveLength(1);
  });

  it("gives the notices the orb without digits", async () => {
    const still = (await stillPicture())!;
    expect(still.equals(readFileSync(new URL("../src/sign-in/email/assets/orb-still.png", import.meta.url)))).toBe(true);
    for (const template of ["METHOD_ADDED", "METHOD_REMOVED", "EMAIL_CHANGED", "PASSKEY_FIRST", "PASSKEY_ADDED", "PASSKEY_THIRD", "PASSKEY_REMOVED"] as const) {
      const mail = await renderEmail(template);
      expect(mail.images).toEqual([{ contentId: "sync-orb-still", filename: "sync.png", content: still }]);
    }
  });
});

describe("sending a picture", () => {
  it("posts it inline, with the same body on every repeat", async () => {
    const bodies: string[] = [];
    const adapter = resendAdapter({
      apiKey: "re_key",
      from: "Sync <login@auth.example.com>",
      fetchImpl: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response("{}", { status: 500 });
      },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const mail = await renderEmail("CODE", "000000");
      await adapter.send({ operationId: "o", idempotencyKey: "otp/o", template: "CODE", recipient: "a@example.com", expiresAt: new Date().toISOString(), ...mail });
    }
    expect(bodies[1]).toBe(bodies[0]);
    const body = JSON.parse(bodies[0]!) as { attachments: Array<Record<string, string>> };
    expect(body.attachments).toHaveLength(1);
    expect(Object.keys(body.attachments[0]!).sort()).toEqual(["content", "content_id", "content_type", "filename"]);
    expect(body.attachments[0]).toMatchObject({ filename: "sync.png", content_id: "sync-code", content_type: "image/png" });
    expect(readCode(Buffer.from(body.attachments[0]!.content!, "base64"))).toBe("000000");
    expect(bodies[0]!.length).toBeLessThan(300 * 1024);
  });
});
