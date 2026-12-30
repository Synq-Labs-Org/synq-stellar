/**
 * For wherever a group vault's own address can be read or copied. Both vaults count only money their own functions
 * moved, and neither can send back anything else (docs/ASSET_VAULT.md, "Booked, not actual"; contracts/group-vault).
 */
export function VaultAddressWarning({ use }: { use: "Add money" | "Deposit" }) {
  return <p className="pad muted">Do not send money straight to this address. It is not counted for anyone and cannot be had back. Use {use}.</p>;
}
