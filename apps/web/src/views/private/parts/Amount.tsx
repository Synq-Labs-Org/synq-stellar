/** The very large amount with its coin, the line under it, and the choice between the two coins. */
import { useId, type CSSProperties } from "react";
import { parseDecimal } from "../../../lib/amount.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { UsdcMark, XlmMark } from "../../../ui/Coin.tsx";
import { coinName } from "../format.ts";

/** Atoms of what was typed: above zero, at most 7 decimals. Null otherwise. */
export function atomsOf(text: string): bigint | null {
  const atoms = parseDecimal(text.replace(/\.$/, ""), 7);
  return atoms !== null && atoms > 0n && atoms < 1n << 64n ? atoms : null;
}

export function Amount({ value, onChange, asset, note, bad }: {
  value: string; onChange: (value: string) => void; asset: AssetId; note?: string | undefined; bad?: boolean | undefined;
}) {
  const id = useId();
  const unreadable = value !== "" && atomsOf(value) === null && !/^0?\.?0*$/.test(value);
  const said = unreadable ? "A number with at most 7 decimals." : note;
  return (
    <div className={bad || unreadable ? "pv-amount bad" : "pv-amount"} style={{ "--digits": Math.max(value.length, 4) } as CSSProperties}>
      <div>
        <input type="text" {...(matchMedia("(pointer: fine)").matches ? { "data-first": true } : {})} inputMode="decimal" autoComplete="off" aria-label={`Amount in ${coinName(asset)}`} aria-describedby={id} aria-invalid={bad || unreadable || undefined}
          value={value} placeholder="0" size={1} style={{ width: `${Math.max(value.length, 1) + 0.15}ch` }} maxLength={21}
          onChange={(e) => onChange(e.target.value.replace(",", "."))} />
        {asset === 1 ? <XlmMark size={28} /> : <UsdcMark size={28} />}
      </div>
      <small id={id} role="status">{said}</small>
    </div>
  );
}

export function CoinPick({ value, onChange }: { value: AssetId; onChange: (asset: AssetId) => void }) {
  return (
    <div className="pv-coins" role="group" aria-label="Coin">
      {([1, 2] as const).map((asset) => (
        <button key={asset} type="button" aria-pressed={value === asset} onClick={() => onChange(asset)}>
          {asset === 1 ? <XlmMark size={18} /> : <UsdcMark size={18} />}{coinName(asset)}
        </button>
      ))}
    </div>
  );
}
