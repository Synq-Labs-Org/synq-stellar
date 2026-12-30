import { Address, xdr } from "@stellar/stellar-sdk";

/** What an entry holds. `guard` entries are what stops a second use of a nonce, deposit key or intent. */
export type Role = "code" | "instance" | "balance" | "accounting" | "guard" | "position" | "record";

export interface Target {
  readonly key: xdr.LedgerKey;
  /** Base64 XDR of the key: the identity used to match RPC answers. */
  readonly id: string;
  readonly contract: string | null;
  readonly label: string;
  readonly role: Role;
  /** Belongs to a protocol others use: its upkeep is not only ours. */
  readonly shared: boolean;
  /** The vault cannot exist without it, so an absent answer is an error. */
  readonly required: boolean;
  /** Lower is more urgent when ordering upkeep: whoever would lose access first goes first. */
  readonly priority?: number;
}

export type TargetOptions = { readonly shared?: boolean; readonly required?: boolean; readonly priority?: number };

export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const addr = (a: string) => new Address(a).toScVal();
export const u32 = (n: number) => xdr.ScVal.scvU32(n);
export const u64 = (n: bigint) => xdr.ScVal.scvU64(n);
export const bytes32 = (hex: string) => {
  const raw = Buffer.from(hex, "hex");
  if (raw.length !== 32 || raw.toString("hex") !== hex.toLowerCase()) throw new TypeError(`not 32 bytes of hex: ${hex}`);
  return xdr.ScVal.scvBytes(raw);
};

/** A `#[contracttype]` enum key is encoded as a vector of the variant name followed by its fields. */
export const variant = (name: string, ...fields: xdr.ScVal[]) => xdr.ScVal.scvVec([sym(name), ...fields]);

export function target(key: xdr.LedgerKey, contract: string | null, label: string, role: Role, o: TargetOptions = {}): Target {
  return { key, id: key.toXdr("base64"), contract, label, role, shared: o.shared ?? false, required: o.required ?? false,
    ...(o.priority === undefined ? {} : { priority: o.priority }) };
}

const data = (contract: string, key: xdr.ScVal) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: new Address(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent,
}));

export const persistent = (contract: string, key: xdr.ScVal, label: string, role: Role, o?: TargetOptions) =>
  target(data(contract, key), contract, label, role, o);

export const instance = (contract: string, label: string, o?: TargetOptions) =>
  target(data(contract, xdr.ScVal.scvLedgerKeyContractInstance()), contract, `${label} instance`, "instance", o);

export const code = (wasmHash: Buffer, label: string, o?: TargetOptions) =>
  target(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash })), null, `${label} code`, "code", o);

/** The Stellar Asset Contract's balance key for a contract holder. Other tokens may use another layout. */
export const balance = (token: string, holder: string, label: string, o?: TargetOptions) =>
  persistent(token, variant("Balance", addr(holder)), label, "balance", o);
