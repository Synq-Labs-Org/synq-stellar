/**
 * Billing text at rest: the cipher and keys of signed transaction bytes (`@sync-stellar/ledger`), each value bound to
 * its business, invoice and field, so that one moved to another place does not open. Without a key nothing is written,
 * and a value that does not open is an error: it is never shown empty or as stored.
 */
import { Refusal } from "@sync-stellar/domain";
import type { SignedBytesCipher } from "@sync-stellar/ledger";

const unavailable = () => new Refusal("CAPABILITY_UNAVAILABLE", { capability: "billing-data" });

export interface Place { readonly businessId: string; readonly invoiceId: string }

export function billingVault(cipher: SignedBytesCipher | null) {
  // The first part of the associated data never looks like an execution's: those are IDs without a colon.
  const context = (p: Place) => `invoice:${p.businessId}:${p.invoiceId}`;
  return {
    seal(plain: string, place: Place, field: string): string {
      if (!cipher) throw unavailable();
      return cipher.seal(plain, context(place), field);
    },
    open(stored: string, place: Place, field: string): string {
      if (!cipher || !stored.startsWith("enc1:")) throw unavailable();
      try {
        return cipher.open(stored, context(place), field);
      } catch {
        throw unavailable();
      }
    },
  };
}
