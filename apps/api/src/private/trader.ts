/**
 * Sync's test trader: a private wallet of its own, from its recovery code, on the wallet package. It builds its half of a
 * swap here rather than with the package's payment builder, because what it pays is sealed by the asker.
 */
import { randomBytes } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import {
  emptyState, extOf, KIND, markPending, openNote, sealNote, spendable, sync as walletSync, WalletSecrets, type OwnNote, type PrivateProver, type ProverInput,
} from "@sync-stellar/private-wallet";
import { PRIVATE_FIELD } from "@sync-stellar/schemas";
import type { PoolFacts, PoolReader } from "./chain.ts";
import type { NoteCache } from "./notes.ts";
import type { Hashes, SwapTrader } from "./port.ts";
import { raw, sideOf } from "./xdr.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export const nullifierHashes = (prover: Pick<PrivateProver, "nullifier">): Hashes => ({ nullifier: (nk, rho, position) => prover.nullifier(nk, rho, position) });

export async function createTrader(deps: {
  prover: PrivateProver; verifyingKey: Uint8Array; code: string; passphrase: string; facts: PoolFacts;
  reader: PoolReader; cache: NoteCache;
}): Promise<SwapTrader> {
  const { prover, facts, passphrase } = deps;
  const secrets = WalletSecrets.fromCode(deps.code);
  const me = await prover.derive(secrets.forProver());
  const viewPublic = secrets.viewPublic();
  let state = emptyState(passphrase, facts.pool);

  let lane: Promise<unknown> = Promise.resolve();
  const inLane = <T>(run: () => Promise<T>): Promise<T> => {
    const next = lane.then(run);
    lane = next.catch(() => {});
    return next;
  };

  async function sync(): Promise<void> {
    const held = await deps.cache.current();
    state = await walletSync(state, {
      prover, secrets,
      ledger: { head: async () => ({ count: held.count, root: held.root, time: held.time }), isSpent: (nf) => deps.reader.isSpent(nf) },
      source: { notes: async (from) => held.notes.slice(from).map((n) => ({ position: n.position, leaf: n.leaf, sealed: raw(n.sealed) })) },
    });
  }

  return {
    owner: me.owner,
    viewPublic: hex(viewPublic),
    oc: (owner, rho) => prover.oc(owner, rho),
    leaf: (asset, amount, oc) => prover.leaf(asset, amount.toString(), oc),
    readable(sealed, note) {
      const found = openNote(raw(sealed), secrets.viewSecret(), viewPublic);
      return found !== null && found.asset === note.asset && found.amount === note.amount && found.rho === note.rho;
    },
    verify: (spend) => prover.verify(deps.verifyingKey, spend.proof, [...spend.inputs, extOf(passphrase, facts.pool, sideOf(spend.side))])
      .catch(() => false),
    free: (asset) => inLane(async () => {
      await sync();
      return spendable(state, asset).map((n) => ({ position: n.position, amount: n.amount }));
    }),
    half: ({ asset, notes, pay, requireLeaf, deadline }) => inLane(async () => {
      await sync();
      const inputs = notes.map((position) => spendable(state, asset).find((n) => n.position === position));
      if (inputs.length < 1 || inputs.length > 2 || inputs.some((n) => !n)) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "TRADER" });
      const spent = inputs as OwnNote[];
      const change = spent.reduce((sum, n) => sum + n.amount, 0n) - pay.amount;
      if (change < 0n) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "TRADER" });

      const paymentId = new Uint8Array(randomBytes(16));
      const rho = (BigInt(`0x${randomBytes(64).toString("hex")}`) % PRIVATE_FIELD).toString(16).padStart(64, "0");
      const changeOc = await prover.oc(me.owner, rho);
      const paid = { amount: pay.amount.toString(), oc: pay.oc, sealed: raw(pay.sealed) };
      const kept = {
        amount: change.toString(), oc: changeOc,
        sealed: sealNote({ kind: KIND.change, asset, amount: change, rho, sender: me.owner, paymentId, memo: new Uint8Array(0) }, viewPublic),
      };
      // So that which note is the change does not show by its place.
      const outputs = randomBytes(1)[0]! & 1 ? [paid, kept] as const : [kept, paid] as const;
      const built = {
        recipient: null, relayer: null, fee: 0n, deadline, requireLeaf,
        sealed: [outputs[0].sealed, outputs[1].sealed] as [Uint8Array, Uint8Array],
      };
      const proverInputs: ProverInput[] = [];
      for (const n of spent) {
        proverInputs.push({ amount: n.amount.toString(), rho: n.rho, position: n.position, path: await prover.path(state.leaves, n.position) });
      }
      const proved = await prover.spend({
        ...secrets.forProver(), asset, inputs: [proverInputs[0]!, proverInputs[1] ?? null],
        outputs: [{ amount: outputs[0].amount, oc: outputs[0].oc }, { amount: outputs[1].amount, oc: outputs[1].oc }],
        pubOut: "0", pubAsset: 0, root: state.root, ext: extOf(passphrase, facts.pool, built),
      });
      const id = hex(paymentId);
      state = markPending(state, { paymentId: id, nullifiers: proved.inputs.slice(1, 1 + spent.length), deadline },
        change > 0n ? [{ paymentId: id, asset, amount: change, rho, kind: KIND.change }] : []);
      return {
        spend: {
          proof: proved.proof, inputs: proved.inputs,
          side: { recipient: null, relayer: null, fee: "0", deadline, sealed: built.sealed.map(hex), requireLeaf },
        },
        dropped() {
          state = { ...state, pending: state.pending.filter((p) => p.paymentId !== id), expected: state.expected.filter((e) => e.paymentId !== id) };
        },
      };
    }),
  };
}
