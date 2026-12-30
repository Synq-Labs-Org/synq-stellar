// The `ext` value and the open-exit message, built with @stellar/stellar-sdk.
// tests/tests/vectors.rs asserts that the pool computes the same bytes.
// Usage: node scripts/vectors.mjs <folder of @stellar/stellar-sdk>
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const sdk = await import(pathToFileURL(`${process.argv[2]}/lib/esm/index.js`).href);
const { Address, StrKey, xdr, nativeToScVal, Networks } = sdk.default ?? sdk;

const sha = (b) => createHash("sha256").update(b).digest();
const network = sha(Networks.TESTNET);
const pool = StrKey.encodeContract(Buffer.alloc(32, 1));
const account = (n) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));

const bytes = (b) => xdr.ScVal.scvBytes(Buffer.from(b));
const address = (a) => new Address(a).toScVal();
const u32 = (n) => xdr.ScVal.scvU32(n);
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const none = xdr.ScVal.scvVoid();
const entry = (name, val) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });

export function ext(side) {
  // Keys in alphabetical order, as the contract stores a struct.
  const map = xdr.ScVal.scvMap([
    entry("deadline", u64(side.deadline)),
    entry("fee", u64(side.fee)),
    entry("recipient", side.recipient ? address(side.recipient) : none),
    entry("relayer", side.relayer ? address(side.relayer) : none),
    entry("require_leaf", side.requireLeaf ? bytes(side.requireLeaf) : none),
    entry("sealed", xdr.ScVal.scvVec(side.sealed.map(bytes))),
  ]);
  const digest = sha(xdr.ScVal.scvVec([bytes(network), address(pool), map]).toXDR());
  digest[0] = 0;
  return digest.toString("hex");
}

export function exitDigest(x) {
  const all = [
    xdr.ScVal.scvString("Sync open exit"),
    bytes(network),
    address(pool),
    u32(x.asset),
    u64(x.amount),
    bytes(x.rho),
    u32(x.position),
    address(x.to),
  ];
  return sha(xdr.ScVal.scvVec(all).toXDR()).toString("hex");
}

const sealed = [Buffer.alloc(176, 0x11), Buffer.alloc(176, 0x22)];
const side = { deadline: 1800000600, fee: 10000000, recipient: account(2), relayer: account(3), sealed };
const rho = Buffer.alloc(32);
rho[31] = 5;
console.log("pool", pool);
console.log("to", account(2));
console.log("relayer", account(3));
console.log("ext", ext(side));
console.log("ext_swap", ext({ deadline: 1800000600, fee: 0, sealed, requireLeaf: Buffer.alloc(32, 0).fill(7, 1) }));
console.log("exit", exitDigest({ asset: 1, amount: 400000000, rho, position: 7, to: account(2) }));
