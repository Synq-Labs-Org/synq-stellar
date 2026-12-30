/** A figure with its coin. An amount that was not read is "…", never 0. */
import type { CSSProperties } from "react";
import { grouped } from "../../../lib/amount.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { UsdcMark, XlmMark } from "../../../ui/Coin.tsx";
import { coinName } from "../format.ts";

export function CoinOf({ asset, size }: { asset: AssetId; size: number }) {
  return <>{asset === 1 ? <XlmMark size={size} /> : <UsdcMark size={size} />}<span className="sr-only">{coinName(asset)}</span></>;
}

export function Figure({ atoms, asset, coin, className }: { atoms: bigint | null; asset: AssetId; coin: number; className?: string }) {
  const text = atoms === null ? "…" : grouped(atoms);
  return (
    <p className={className} style={{ "--digits": Math.max(text.length, 5) } as CSSProperties}>
      {atoms === null ? <><span aria-hidden="true">…</span><span className="sr-only">Not read</span></> : <span>{text}</span>}
      <CoinOf asset={asset} size={coin} />
    </p>
  );
}
