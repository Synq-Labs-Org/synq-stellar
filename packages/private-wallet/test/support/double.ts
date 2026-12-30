/**
 * TEST DOUBLES, not the pool and not a prover. SHA-256 stands in for every hash and a "proof" is only a digest of the
 * public values, so nothing here protects anything. The double does refuse what the circuit and the pool refuse (spec
 * sections 4 and 5), so that a wallet mistake fails a test.
 */
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { fromHex, hex32, randomBytes, reduce, toHex, type Hex32 } from "../../src/bytes.ts";
import type { PrivateProver, Proof, SpendRequest } from "../../src/prover.ts";
import type { BuiltOpenExit } from "../../src/spend.ts";
import type { LedgerNote, LedgerPort, NoteSource } from "../../src/sync.ts";
import { extOf, openExitDigest, type Spend } from "../../src/xdr.ts";

export const PASSPHRASE = "Test SDF Network ; September 2015";
export const POOL = "CCBVDCF4UNZEG3BKMVX27NZQWPVQHGU4N7SVQWHOV3UXFLGXKBVHLAWT";
export const DEPTH = 20;

const hash = (...parts: (string | number | bigint)[]): Hex32 => hex32(reduce(sha256(new TextEncoder().encode(parts.join("|")))));
const exitHash = (exitPk: string): Hex32 => "00" + toHex(sha256(fromHex(exitPk, 32))).slice(2);
export const doubleOwner = (exitPk: string, nk: Hex32, pkHash: Hex32) => hash("owner", exitHash(exitPk), hash("nkh", nk), pkHash);

const node = (left: Hex32, right: Hex32) => hash("node", left, right);
const zeros = ["0".repeat(64)];
for (let i = 0; i < DEPTH; i++) zeros.push(node(zeros[i]!, zeros[i]!));

function tree(leaves: readonly Hex32[], position: number): { root: Hex32; path: Hex32[] } {
  let level = [...leaves];
  let at = position;
  const path: Hex32[] = [];
  for (let depth = 0; depth < DEPTH; depth++) {
    path.push(level[at ^ 1] ?? zeros[depth]!);
    const next: Hex32[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(node(level[i]!, level[i + 1] ?? zeros[depth]!));
    level = next;
    at >>= 1;
  }
  return { root: level[0] ?? zeros[DEPTH]!, path };
}
const climb = (leaf: Hex32, position: number, path: readonly Hex32[]) =>
  path.reduce((acc, sibling, i) => (position >> i) & 1 ? node(sibling, acc) : node(acc, sibling), leaf);

const fake = (inputs: readonly Hex32[]): Proof => {
  const digest = toHex(sha256(new TextEncoder().encode(inputs.join("|"))));
  return { a: digest.repeat(3), b: digest.repeat(6), c: digest.repeat(3) };
};

export class DoubleProver implements PrivateProver {
  async derive(s: { nk64: string; spend64: string; exitPk: string }) {
    const nk = hex32(reduce(fromHex(s.nk64, 64)));
    const spendPublic = { x: hash("pk.x", s.spend64), y: hash("pk.y", s.spend64) };
    const pkHash = hash("pkh", spendPublic.x, spendPublic.y);
    return { nk, spendPublic, pkHash, owner: doubleOwner(s.exitPk, nk, pkHash) };
  }
  async oc(owner: Hex32, rho: Hex32) { return hash("oc", owner, rho); }
  async leaf(asset: number, amount: string, oc: Hex32) { return hash("note", asset, amount, oc); }
  async nullifier(nk: Hex32, rho: Hex32, position: number) { return hash("nf", nk, rho, position); }
  async root(leaves: readonly Hex32[]) { return tree(leaves, 0).root; }
  async path(leaves: readonly Hex32[], position: number) { return tree(leaves, position).path; }

  async spend(r: SpendRequest) {
    const { nk, owner } = await this.derive(r);
    let into = 0n;
    const nullifiers: Hex32[] = [];
    for (const input of r.inputs) {
      if (!input) { nullifiers.push(hex32(reduce(randomBytes(64)))); continue; }
      const leaf = await this.leaf(r.asset, input.amount, await this.oc(owner, input.rho));
      if (BigInt(input.amount) > 0n && climb(leaf, input.position, input.path) !== r.root) throw new Error("double: not in tree");
      into += BigInt(input.amount);
      nullifiers.push(await this.nullifier(nk, input.rho, input.position));
    }
    let out = BigInt(r.pubOut);
    const commitments: Hex32[] = [];
    for (const o of r.outputs) {
      out += BigInt(o.amount);
      commitments.push(await this.leaf(r.asset, o.amount, o.oc));
    }
    if (into !== out) throw new Error("double: sums differ");
    if (BigInt(r.pubOut) > 0n && r.pubAsset !== r.asset) throw new Error("double: wrong public asset");
    const inputs = [r.root, nullifiers[0]!, nullifiers[1]!, commitments[0]!, commitments[1]!, hex32(BigInt(r.pubOut)), hex32(BigInt(r.pubAsset))];
    return { proof: fake([...inputs, r.ext]), inputs };
  }
  async verify(_key: Uint8Array, proof: Proof, inputs: readonly Hex32[]) {
    return inputs.length === 8 && JSON.stringify(fake(inputs)) === JSON.stringify(proof);
  }
}

/** A ledger in memory with the pool's rules. A refused call changes nothing. */
export class DoublePool implements LedgerPort, NoteSource {
  readonly prover = new DoubleProver();
  time = 1_000_000;
  leaves: Hex32[] = [];
  sealed: Uint8Array[] = [];
  spent = new Set<Hex32>();
  roots: Hex32[] = [zeros[DEPTH]!];
  held = new Map<number, bigint>();
  page = 3;

  async head() { return { count: this.leaves.length, root: this.roots.at(-1)!, time: this.time }; }
  async isSpent(nullifier: Hex32) { return this.spent.has(nullifier); }
  async notes(from: number): Promise<LedgerNote[]> {
    return this.leaves.slice(from, from + this.page).map((leaf, i) => ({ position: from + i, leaf, sealed: this.sealed[from + i]! }));
  }

  async #append(leaves: Hex32[], sealed: Uint8Array[]) {
    this.leaves.push(...leaves);
    this.sealed.push(...sealed);
    this.roots.push(tree(this.leaves, 0).root);
  }

  async payIn(asset: number, amount: bigint, oc: Hex32, sealed: Uint8Array) {
    this.held.set(asset, (this.held.get(asset) ?? 0n) + amount);
    await this.#append([await this.prover.leaf(asset, amount.toString(), oc)], [sealed]);
  }

  async #check(s: Spend, spent: Set<Hex32>) {
    const [root, nf1, nf2, , , pubOut, pubAsset] = s.inputs as [Hex32, Hex32, Hex32, Hex32, Hex32, Hex32, Hex32];
    if (this.time > s.side.deadline) throw new Error("double: too late");
    if (!this.roots.slice(-128).includes(root)) throw new Error("double: unknown root");
    if (!await this.prover.verify(new Uint8Array(0), s.proof, [...s.inputs, extOf(PASSPHRASE, POOL, s.side)])) throw new Error("double: bad proof");
    for (const nf of [nf1, nf2]) {
      if (spent.has(nf)) throw new Error("double: already spent");
      spent.add(nf);
    }
    const out = BigInt(`0x${pubOut}`);
    if (out > 0n) {
      const asset = Number(BigInt(`0x${pubAsset}`));
      const left = (this.held.get(asset) ?? 0n) - out;
      if (left < 0n) throw new Error("double: more out than in");
      this.held.set(asset, left);
    }
  }

  async transact(s: Spend) {
    if (s.side.requireLeaf !== null) throw new Error("double: a swap side alone");
    await this.#check(s, this.spent);
    await this.#append([s.inputs[3]!, s.inputs[4]!], s.side.sealed);
  }

  async swap(first: Spend, second: Spend) {
    for (const [mine, other] of [[first, second], [second, first]] as const) {
      if (!mine.side.requireLeaf || !other.inputs.slice(3, 5).includes(mine.side.requireLeaf)) throw new Error("double: demanded leaf missing");
      if (BigInt(`0x${mine.inputs[5]}`) !== 0n) throw new Error("double: a swap pays nothing out");
    }
    const spent = new Set(this.spent);
    await this.#check(first, spent);
    await this.#check(second, spent);
    this.spent = spent;
    await this.#append([first, second].flatMap((s) => [s.inputs[3]!, s.inputs[4]!]), [...first.side.sealed, ...second.side.sealed]);
  }

  async openExit(exit: BuiltOpenExit) {
    if (!ed25519.verify(exit.signature, openExitDigest(PASSPHRASE, POOL, exit), exit.exitPk)) throw new Error("double: bad signature");
    const owner = doubleOwner(toHex(exit.exitPk), exit.nk, exit.pkHash);
    const leaf = await this.prover.leaf(exit.asset, exit.amount.toString(), await this.prover.oc(owner, exit.rho));
    if (!this.roots.slice(-128).includes(climb(leaf, exit.position, exit.path))) throw new Error("double: unknown root");
    const nf = await this.prover.nullifier(exit.nk, exit.rho, exit.position);
    if (this.spent.has(nf)) throw new Error("double: already spent");
    this.spent.add(nf);
    this.held.set(exit.asset, this.held.get(exit.asset)! - exit.amount);
  }
}

