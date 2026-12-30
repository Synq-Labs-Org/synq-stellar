/** The reader of the pool's view calls, against a made-up node (LOCAL_UNIT) that answers in the contract's shapes. */
import { StrKey, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { createChainClient, type RpcPort } from "@sync-stellar/chain-stellar";
import { describe, expect, it } from "vitest";
import { poolReader } from "../src/rpc.ts";
import { address, bytes, u32 } from "../src/xdr.ts";
import { PASSPHRASE, POOL } from "./support/double.ts";

const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: n }));
const list = (...v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const bool = (v: boolean) => xdr.ScVal.scvBool(v);
const token = StrKey.encodeContract(Buffer.alloc(32, 5));

function node(count: number) {
  const answers: Record<string, (args: xdr.ScVal[]) => xdr.ScVal> = {
    count: () => u32(count),
    root: () => bytes(new Uint8Array(32).fill(1)),
    note: ([position]) => map({ leaf: bytes(new Uint8Array(32).fill((position as unknown as { u32: number }).u32)), sealed: bytes(new Uint8Array(176).fill(2)) }),
    is_spent: () => bool(true),
    known_root: () => bool(false),
    total: () => i128(7n),
    config: () => map({ config: map({ max_pay_in: list(i128(1n)), max_total: list(i128(2n)), pauser: address(POOL), tokens: list(address(token)) }), pay_ins_paused: bool(true) }),
  };
  const server = {
    getNetwork: async () => ({ passphrase: PASSPHRASE }),
    getLatestLedger: async () => ({ sequence: 9, closeTime: "1234" }),
    async simulateTransaction(tx: Transaction) {
      const op = TransactionBuilder.fromXdr(tx.toXdr(), PASSPHRASE) as Transaction;
      const call = (op.operations[0] as { func: { invokeContract: { functionName: { toString(): string }; args: xdr.ScVal[] } } }).func.invokeContract;
      return { latestLedger: 9, result: { retval: answers[call.functionName.toString()]!(call.args), auth: [] } };
    },
  } as unknown as RpcPort;
  return createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org", server });
}

describe("pool reader", () => {
  it("reads what the contract answers", async () => {
    const pool = poolReader(node(3), POOL);
    expect(await pool.head()).toEqual({ count: 3, root: "01".repeat(32), time: 1234 });
    const notes = await pool.notes(1);
    expect(notes.map((n) => [n.position, n.leaf.slice(0, 2), n.sealed.length])).toEqual([[1, "01", 176], [2, "02", 176]]);
    expect(await pool.notes(3)).toEqual([]);
    expect([await pool.isSpent("00".repeat(32)), await pool.knownRoot("00".repeat(32)), await pool.total(1)]).toEqual([true, false, 7n]);
    expect(await pool.config()).toEqual({ tokens: [token], maxPayIn: [1n], maxTotal: [2n], pauser: POOL, payInsPaused: true });
  });
});
