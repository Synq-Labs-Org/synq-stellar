/** What the goal contract and the coins say. Reads only. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { InvocationArg } from "./wire.ts";

const addressVal = (a: string): xdr.ScVal => Address.fromString(a).toScVal();
const bytes32Val = (hex: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));

/** An argument of `expectedInvocation` as the value sent, so that what is sent and what is checked have one source. */
export function scValOf(arg: InvocationArg): xdr.ScVal {
  switch (arg.type) {
    case "address": return addressVal(arg.value);
    case "bytes32": return bytes32Val(arg.value);
    case "i128": return nativeToScVal(BigInt(arg.value), { type: "i128" });
    case "scval": return xdr.ScVal.fromXdr(arg.value, "base64");
    default: throw new Refusal("REQUEST_INVALID", { field: arg.name });
  }
}

export type ChainState = "OPEN" | "PAID" | "CANCELLED";
const STATES: readonly ChainState[] = ["OPEN", "PAID", "CANCELLED"];
export interface ChainGoal { state: ChainState; raised: bigint; fullAt: bigint; ledger: number }

export interface GoalChain {
  /** Null: the contract has no such goal. An archived one is refused, never read as absent. */
  goal(id: string): Promise<ChainGoal | null>;
  given(id: string, member: string): Promise<bigint>;
  /** A contract at this address. */
  contractExists(address: string): Promise<boolean>;
  /** Whether a transfer of the coin to this address would be taken now. */
  canReceive(token: string, address: string): Promise<boolean>;
  /** The goal contract runs the code this package was written for. */
  verifyCode(): Promise<void>;
  /** Ledger close time, unix seconds. */
  now(): Promise<number>;
}

export function goalChain(client: ChainClient, deployment: { contract: string; wasmHash: string }): GoalChain {
  const { contract } = deployment;
  let verified = false;
  const contractExists = async (address: string): Promise<boolean> => {
    try {
      await readContractIdentity(client, address);
      return true;
    } catch (error) {
      if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return false;
      throw error;
    }
  };
  return {
    contractExists,
    async goal(id) {
      const found = await readContract(client, contract, "goal", [bytes32Val(id)]);
      const value = found.value as { state: number; raised: bigint; full_at: bigint } | null | undefined;
      if (!value) return null;
      const state = STATES[Number(value.state)];
      if (!state) throw new Refusal("READ_FAILED", { contract, fn: "goal" });
      return { state, raised: value.raised, fullAt: value.full_at, ledger: found.ledger };
    },
    async given(id, member) {
      const { value } = await readContract(client, contract, "given", [bytes32Val(id), addressVal(member)]);
      if (typeof value !== "bigint") throw new Refusal("READ_FAILED", { contract, fn: "given" });
      return value;
    },
    async canReceive(token, address) {
      // A missing account or trust line, or a holder the issuer has not let in, answers with an error or `false`.
      try {
        const { value } = await readContract(client, token, "authorized", [addressVal(address)]);
        if (value !== true) return false;
        await readContract(client, token, "balance", [addressVal(address)]);
        return true;
      } catch (error) {
        if (error instanceof Refusal && error.code === "READ_FAILED") return false;
        throw error;
      }
    },
    async verifyCode() {
      if (verified) return;
      if ((await readContractIdentity(client, contract)).wasmHash !== deployment.wasmHash) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "code" });
      verified = true;
    },
    async now() {
      return Number((await (await client.rpc()).getLatestLedger()).closeTime);
    },
  };
}
