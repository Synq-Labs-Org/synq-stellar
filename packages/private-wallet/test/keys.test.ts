import { inspect } from "node:util";
import { x25519 } from "@noble/curves/ed25519";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fromHex, toHex } from "../src/bytes.ts";
import { decodeReceivingKey, encodeReceivingKey, receivingKeyMessage } from "../src/receiving.ts";
import { encodeNote, KIND, openNote, SEALED_LENGTH, sealNote, type NoteMessage } from "../src/sealed.ts";
import { newRecoveryCode, parseRecoveryCode, WalletSecrets } from "../src/secrets.ts";
import { extOf, openExitDigest } from "../src/xdr.ts";
import { PASSPHRASE, POOL } from "./support/double.ts";
import vector from "./vectors.json" with { type: "json" };

const code = vector.code;
const secrets = WalletSecrets.fromCode(code);
const paymentId = new Uint8Array(16).fill(7);
const account = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const refusal = (code: string) => expect.objectContaining({ code });

describe("recovery code", () => {
  it("matches the stored vector", () => {
    expect(newRecoveryCode(fromHex(vector.entropy, 16))).toBe(code);
    expect(secrets.forProver()).toEqual(vector.forProver);
    expect(toHex(secrets.viewSecret())).toBe(vector.viewSecret);
    expect(toHex(secrets.viewPublic())).toBe(vector.viewPublic);
    expect(secrets.noteRandom(paymentId, 0)).toBe(vector.noteRandom);
    expect(toHex(secrets.oneTimeSeed(0))).toBe(vector.oneTimeSeed0);
    expect(toHex(secrets.oneTimeSeed(1))).toBe(vector.oneTimeSeed1);
  });

  it("is 12 words and different every time", () => {
    const codes = new Set(Array.from({ length: 50 }, () => newRecoveryCode()));
    expect(codes.size).toBe(50);
    for (const c of codes) expect(c.split(" ")).toHaveLength(12);
  });

  it("forgives capitals and spaces", () => {
    expect(parseRecoveryCode(`  ${code.toUpperCase().replaceAll(" ", " \n\t ")}  `).code).toBe(code);
  });

  it("refuses with a reason and never repeats a word", () => {
    const words = code.split(" ");
    expect(() => parseRecoveryCode(words.slice(1).join(" "))).toThrow(refusal("RECOVERY_WORD_COUNT"));
    expect(() => parseRecoveryCode("")).toThrow(refusal("RECOVERY_WORD_COUNT"));
    expect(() => parseRecoveryCode([...words.slice(0, 2), "xylophonez", ...words.slice(3)].join(" ")))
      .toThrow(expect.objectContaining({ code: "RECOVERY_UNKNOWN_WORD", detail: { place: "3" } }));
    expect(() => parseRecoveryCode([...words.slice(0, 11), "zoo"].join(" "))).toThrow(refusal("RECOVERY_CHECKSUM"));
  });

  it("cannot be printed by accident", () => {
    const shown = [JSON.stringify({ secrets }), inspect({ secrets }, { showHidden: true, depth: 5 }), `${secrets}`, Object.keys(secrets).join()].join("\n");
    for (const secret of [vector.forProver.nk64, vector.forProver.spend64, vector.viewSecret, "abandon", "0, 1, 2, 3"]) expect(shown).not.toContain(secret);
  });
});

describe("receiving key", () => {
  const key = { owner: "01".repeat(32), viewPublic: secrets.viewPublic() };

  it("goes to text and back", () => {
    expect(encodeReceivingKey(key)).toBe(vector.receivingKey);
    expect(decodeReceivingKey(` ${vector.receivingKey}\n`)).toEqual(key);
  });

  it("refuses any single changed character", () => {
    const text = vector.receivingKey;
    fc.assert(fc.property(fc.integer({ min: 0, max: text.length - 1 }), fc.constantFrom(..."qpzry9x8gf2tvdw0s3jn54khce6mua7l"), (at, c) => {
      fc.pre(text[at] !== c);
      expect(() => decodeReceivingKey(text.slice(0, at) + c + text.slice(at + 1))).toThrow(refusal("RECEIVING_KEY_BAD"));
    }));
  });

  it("is signed as fixed bytes that name network, account, owner and view key", () => {
    const message = toHex(receivingKeyMessage(PASSPHRASE, account, key));
    expect(message).toBe(vector.receivingKeyMessage);
    const others = [
      receivingKeyMessage("Public Global Stellar Network ; September 2015", account, key),
      receivingKeyMessage(PASSPHRASE, POOL, key),
      receivingKeyMessage(PASSPHRASE, account, { ...key, owner: "02".repeat(32) }),
      receivingKeyMessage(PASSPHRASE, account, { ...key, viewPublic: new Uint8Array(32).fill(1) }),
    ].map(toHex);
    expect(new Set([message, ...others]).size).toBe(5);
  });
});

const note: NoteMessage = { kind: KIND.payment, asset: 1, amount: 100_000_000n, rho: "02".repeat(32), sender: "01".repeat(32), paymentId, memo: new TextEncoder().encode("rent") };

describe("sealed message", () => {
  const view = secrets.viewSecret();
  const pub = secrets.viewPublic();

  it("matches the stored vector and is always 176 bytes", () => {
    const sealed = sealNote(note, pub, new Uint8Array(32).fill(9));
    expect(toHex(sealed)).toBe(vector.sealed);
    expect(sealed).toHaveLength(SEALED_LENGTH);
    expect(sealNote({ ...note, memo: new Uint8Array(32).fill(1), amount: (1n << 64n) - 1n }, pub)).toHaveLength(SEALED_LENGTH);
    expect(openNote(sealed, view, pub)).toEqual(note);
    expect(encodeNote(note)).toHaveLength(128);
  });

  it("opens nothing once any byte is changed, cut or added", () => {
    const sealed = sealNote(note, pub);
    fc.assert(fc.property(fc.integer({ min: 0, max: SEALED_LENGTH - 1 }), fc.integer({ min: 1, max: 255 }), (at, flip) => {
      const bad = sealed.slice();
      bad[at] = bad[at]! ^ flip;
      // Bit 255 of an X25519 public key is ignored by the curve, but the key is in the salt.
      expect(openNote(bad, view, pub)).toBeNull();
    }), { numRuns: 200 });
    expect(openNote(sealed.slice(1), view, pub)).toBeNull();
    expect(openNote(new Uint8Array([...sealed, 0]), view, pub)).toBeNull();
    expect(openNote(sealed, new Uint8Array(32).fill(5), x25519.getPublicKey(new Uint8Array(32).fill(5)))).toBeNull();
  });

  it("refuses low-order keys", () => {
    const low = ["00".repeat(32), "01" + "00".repeat(31), "ec" + "ff".repeat(30) + "7f",
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"];
    for (const hex of low) {
      expect(() => sealNote(note, fromHex(hex, 32))).toThrow(refusal("VIEW_KEY_REFUSED"));
      const forged = sealNote(note, pub);
      forged.set(fromHex(hex, 32));
      expect(openNote(forged, view, pub)).toBeNull();
    }
  });
});

describe("pool bytes", () => {
  const sealed = fromHex(vector.sealed, 176);
  const side = { recipient: null, relayer: null, fee: 0n, deadline: 1_800_000_000, sealed: [sealed, sealed] as [Uint8Array, Uint8Array], requireLeaf: null };

  it("hashes the side and the open exit as stored", () => {
    expect(extOf(PASSPHRASE, POOL, side)).toBe(vector.extOfSample);
    expect(toHex(openExitDigest(PASSPHRASE, POOL, { asset: 1, amount: 5n, rho: "02".repeat(32), position: 3, to: account }))).toBe(vector.openExitDigestSample);
  });

  it("changes ext with every field", () => {
    const changes = [{ recipient: account }, { relayer: account }, { fee: 1n }, { deadline: 1 }, { requireLeaf: "03".repeat(32) }, { sealed: [sealed, sealed.map((b) => b ^ 1)] as [Uint8Array, Uint8Array] }];
    const all = [side, ...changes.map((c) => ({ ...side, ...c }))].map((s) => extOf(PASSPHRASE, POOL, s));
    all.push(extOf("Public Global Stellar Network ; September 2015", POOL, side), extOf(PASSPHRASE, account, side));
    expect(new Set(all).size).toBe(all.length);
    for (const ext of all) expect(ext.startsWith("00")).toBe(true);
  });
});
