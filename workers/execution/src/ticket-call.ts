/** The one call this worker can make: `vault.execute(ticket)`, encoded from the kernel's field list and decoded back. */
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { ticketArgs, type ArgType, type Ticket, type TicketArg } from "@sync-stellar/kernel";

function encode(type: ArgType, value: TicketArg["value"]): xdr.ScVal {
  if (type === "address") return Address.fromString(String(value)).toScVal();
  if (type === "bytes32") return nativeToScVal(Buffer.from(String(value), "hex"), { type: "bytes" });
  return nativeToScVal(value, { type });
}

export function ticketScVal(ticket: Ticket): xdr.ScVal {
  return xdr.ScVal.scvMap(ticketArgs(ticket).map((a) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(a.name), val: encode(a.type, a.value) })));
}

const TYPES: Record<string, ArgType> = { scvAddress: "address", scvU64: "u64", scvU32: "u32", scvI128: "i128", scvBytes: "bytes32" };

/** Reads the struct argument back from XDR, keeping whatever is actually there. */
export function decodeTicketArgs(value: xdr.ScVal): TicketArg[] {
  if (value.type !== "scvMap" || !value.map) throw new Refusal("TICKET_MISMATCH", { fields: "args" });
  return value.map.map(({ key, val }) => {
    const type = TYPES[val.type];
    if (key.type !== "scvSymbol" || !type) throw new Refusal("TICKET_MISMATCH", { fields: "args" });
    const native = scValToNative(val) as unknown;
    return { name: key.sym.toString(), type, value: type === "bytes32" ? Buffer.from(native as Uint8Array).toString("hex") : (native as string | number | bigint) };
  });
}
