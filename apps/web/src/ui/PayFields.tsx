/** The fields every payment form shares. */
import { parseDecimal } from "../lib/amount.ts";
import { ASSET_CODES, type AssetCode, type HeldAsset } from "../lib/payments.ts";
import { Field } from "./components.tsx";

export const ADDRESS = /^[GC][A-Z2-7]{55}$/;
/** What the fee limit starts at. The exact fee is shown and approved afterwards; this only stops a surprising one. */
export const FEE_LIMIT: Record<AssetCode, string> = { XLM: "1", USDC: "0.5" };

/** `codes` is wider only where a wallet's own send is being made, which can also move EURC. */

export function AssetChoice<A extends HeldAsset = AssetCode>({ legend, name, value, onChange, codes }: { legend: string; name: string; value: A; onChange: (asset: A) => void; codes?: readonly A[] }) {
  return (
    <fieldset className="choice">
      <legend>{legend}</legend>
      {(codes ?? ASSET_CODES as readonly A[]).map((asset) => (
        <label key={asset}><input type="radio" name={name} checked={value === asset} onChange={() => onChange(asset)} />{asset}</label>
      ))}
    </fieldset>
  );
}

export function AmountField({ label, hint, value, onChange, invalid, placeholder }: { label: string; hint: string; value: string; onChange: (value: string) => void; invalid?: boolean; placeholder?: string | undefined }) {
  return (
    <Field label={label} hint={hint}>{(id) => (
      <input id={id} className="amount-input" inputMode="decimal" autoComplete="off" value={value} {...(placeholder ? { placeholder } : {})} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value)} />
    )}</Field>
  );
}

/** Atoms of an amount above zero with at most 7 decimals, or why not. */
export function amountOf(text: string): { atoms: string } | { problem: string } {
  const atoms = parseDecimal(text, 7);
  if (atoms === null) return { problem: "Enter an amount such as 12.5, with at most 7 decimals and no commas." };
  return atoms > 0n ? { atoms: String(atoms) } : { problem: "The amount must be more than zero." };
}
