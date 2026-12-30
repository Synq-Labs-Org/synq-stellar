/**
 * TEST ONLY. A software P-256 WebAuthn authenticator: no hardware, no user gesture, no browser origin enforcement.
 * Anything it produces is EMULATOR evidence. It reports the EMULATOR AAGUID, and the package does not export this folder.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { Assertion, Attestation } from "../src/webauthn.ts";
import { EMULATOR_AAGUID, P256_ORDER } from "../src/webauthn.ts";

export const EVIDENCE_LABEL = "EMULATOR";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const b64u = (data: Buffer) => data.toString("base64url");

type Cbor = number | string | Buffer | Map<Cbor, Cbor>;
function cbor(value: Cbor): Buffer {
  const head = (major: number, n: number) => n < 24 ? Buffer.from([(major << 5) | n])
    : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

function der(r: bigint, s: bigint): Buffer {
  const integer = (n: bigint) => {
    let hex = n.toString(16);
    if (hex.length % 2) hex = `0${hex}`;
    if (parseInt(hex.slice(0, 2), 16) & 0x80) hex = `00${hex}`;
    return Buffer.concat([Buffer.from([2, hex.length / 2]), Buffer.from(hex, "hex")]);
  };
  const body = Buffer.concat([integer(r), integer(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** Overrides used to build responses a server must refuse. */
export interface Fault {
  readonly origin?: string;
  readonly rpId?: string;
  readonly challenge?: string;
  readonly type?: string;
  readonly flags?: number;
  readonly counter?: number;
  readonly crossOrigin?: boolean;
}

export class SoftwareAuthenticator {
  private readonly keys = new Map<string, { key: KeyObject; counter: number }>();
  readonly origin: string;
  readonly rpId: string;

  constructor(origin = "http://localhost:3000", rpId = "localhost") {
    if (process.env.NODE_ENV === "production") throw new Error("the software authenticator is test only");
    this.origin = origin;
    this.rpId = rpId;
  }

  private clientData(type: string, challenge: string, fault: Fault): Buffer {
    return Buffer.from(JSON.stringify({ type: fault.type ?? type, challenge: fault.challenge ?? challenge, origin: fault.origin ?? this.origin, crossOrigin: fault.crossOrigin ?? false }));
  }

  private authData(flags: number, counter: number, fault: Fault): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(fault.counter ?? counter);
    return Buffer.concat([sha256(fault.rpId ?? this.rpId), Buffer.from([fault.flags ?? flags]), count]);
  }

  register(options: { challenge?: unknown }, fault: Fault = {}): Attestation {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const id = randomBytes(20);
    this.keys.set(b64u(id), { key: privateKey, counter: 0 });
    const cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    // Flags 0x45: user present, user verified, attested credential data.
    const authData = Buffer.concat([this.authData(0x45, 0, fault), Buffer.from(EMULATOR_AAGUID.replaceAll("-", ""), "hex"), Buffer.from([0, id.length]), id, cose]);
    return {
      credentialId: b64u(id),
      clientDataJSON: b64u(this.clientData("webauthn.create", String(options.challenge), fault)),
      attestationObject: b64u(cbor(new Map<Cbor, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))),
    };
  }

  /** Always emits high S, which real authenticators may do and Soroban refuses, so normalisation is exercised. */
  get(credentialId: string, challenge: string, fault: Fault = {}): Assertion {
    const credential = this.keys.get(credentialId);
    if (!credential) throw new Error("software authenticator: unknown credential");
    const clientData = this.clientData("webauthn.get", challenge, fault);
    const authData = this.authData(0x05, ++credential.counter, fault);
    const raw = sign("sha256", Buffer.concat([authData, sha256(clientData)]), { key: credential.key, dsaEncoding: "ieee-p1363" });
    const r = BigInt(`0x${raw.subarray(0, 32).toString("hex")}`);
    let s = BigInt(`0x${raw.subarray(32).toString("hex")}`);
    if (s <= P256_ORDER / 2n) s = P256_ORDER - s;
    return { credentialId, clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(der(r, s)) };
  }
}
