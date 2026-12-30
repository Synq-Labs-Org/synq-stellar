/** In-memory fake RPC serving the recorded TESTNET_READ fixture. Nothing here talks to the network. */
import { readFileSync } from "node:fs";
import { Address, Networks, xdr } from "@stellar/stellar-sdk";
import type { AquariusRpc } from "../src/index.ts";

interface RecordedSimulation {
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly string[];
  readonly retval: string;
  readonly latestLedger: number;
}

export interface Fixture {
  readonly label: string;
  readonly evidenceClass: "TESTNET_READ";
  readonly recordedAt: string;
  readonly rpcUrl: string;
  readonly method: string;
  readonly network: { readonly passphrase: string };
  readonly ledger: number;
  readonly closeTime: string;
  readonly pool: string;
  readonly instances: Readonly<Record<string, string>>;
  readonly simulations: readonly RecordedSimulation[];
}

export const fixture: Fixture = JSON.parse(
  readFileSync(new URL("../fixtures/testnet-read.json", import.meta.url), "utf8"),
) as Fixture;

export interface Call {
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly string[];
}

export interface SimOverride {
  readonly retval?: xdr.ScVal;
  readonly error?: string;
  readonly restore?: boolean;
}

export interface ServerPatch {
  passphrase?: string;
  rpcDown?: boolean;
  latest?: { sequence: number; closeTime: number };
  instance?: (contract: string, instance: xdr.ScContractInstance) => xdr.ScContractInstance;
  simulation?: (call: Call, recorded: xdr.ScVal) => SimOverride | undefined;
}

function cloneInstance(encoded: string): xdr.ScContractInstance {
  const data = xdr.LedgerEntryData.fromXDR(encoded, "hex");
  if (data.type !== "contractData") throw new Error("fixture instance is not contract data");
  const value = data.contractData.val;
  if (value.type !== "scvContractInstance") throw new Error("fixture is not a contract instance");
  return value.instance;
}

export function fixtureServer(patch: ServerPatch = {}): AquariusRpc {
  return {
    getNetwork: async () => {
      if (patch.rpcDown) throw new Error("connect ECONNREFUSED");
      return { passphrase: patch.passphrase ?? fixture.network.passphrase };
    },
    getContractData: async (contractId: string) => {
      if (patch.rpcDown) throw new Error("connect ECONNREFUSED");
      const encoded = fixture.instances[contractId];
      if (!encoded) throw new Error(`no fixture instance for ${contractId}`);
      let instance = cloneInstance(encoded);
      if (patch.instance) instance = patch.instance(contractId, instance);
      const data = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: new Address(contractId).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(instance),
        }),
      );
      return { val: data } as Awaited<ReturnType<AquariusRpc["getContractData"]>>;
    },
    getLatestLedger: async () => {
      if (patch.rpcDown) throw new Error("connect ECONNREFUSED");
      const latest = patch.latest ?? { sequence: fixture.ledger, closeTime: Number(fixture.closeTime) };
      return { sequence: latest.sequence, closeTime: String(latest.closeTime) } as Awaited<ReturnType<AquariusRpc["getLatestLedger"]>>;
    },
    simulateTransaction: async (transaction: unknown) => {
      if (patch.rpcDown) throw new Error("connect ECONNREFUSED");
      const tx = transaction as { operations: Array<{ func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: unknown; args: xdr.ScVal[] } } }> };
      const invocation = tx.operations[0]!.func.invokeContract;
      const call: Call = {
        contract: Address.fromScAddress(invocation.contractAddress).toString(),
        fn: String(invocation.functionName),
        args: invocation.args.map((a) => a.toXDR("hex")),
      };
      const recorded = fixture.simulations.find((s) =>
        s.contract === call.contract && s.fn === call.fn &&
        s.args.length === call.args.length && s.args.every((arg, i) => arg === call.args[i]));
      if (!recorded) throw new Error(`unrecorded simulation ${call.contract.slice(0, 6)}.${call.fn}(${call.args.length})`);
      const original = xdr.ScVal.fromXDR(recorded.retval, "hex");
      const override = patch.simulation?.(call, original);
      if (override?.error !== undefined) return { error: override.error, latestLedger: recorded.latestLedger } as never;
      if (override?.restore) {
        return {
          result: { retval: override.retval ?? original }, latestLedger: recorded.latestLedger,
          transactionData: {}, restorePreamble: { transactionData: {} },
        } as never;
      }
      return { result: { retval: override?.retval ?? original }, latestLedger: recorded.latestLedger } as never;
    },
  } as unknown as AquariusRpc;
}

export const TESTNET = Networks.TESTNET;

export function badExternalRef(owner: string, tag: string): xdr.ContractExecutable {
  return xdr.ContractExecutable.contractExecutableExternalRef(
    new xdr.ContractExecutableExternalRef({ executableOwner: new Address(owner).toScAddress(), tag }),
  );
}
