/** The marks of the coins, drawn here. Decorative: the coin's name is always written beside them. */
import type { Coin } from "../lib/asset-groups.ts";

export function UsdcMark({ size = 40 }: { size?: number }) {
  return (
    <svg className="coin" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" fill="#2775ca" />
      <g fill="none" stroke="#fff" strokeLinecap="round">
        {/* The two side arcs, open at the top and the bottom. */}
        <path d="M12.4 5.6a11 11 0 0 0 0 20.8M19.6 5.6a11 11 0 0 1 0 20.8" strokeWidth="1.9" />
        {/* The dollar sign. */}
        <path d="M19.3 12.7c-.3-1.4-1.6-2.3-3.3-2.3-1.9 0-3.2 1-3.2 2.6 0 3.8 6.6 2.1 6.6 6 0 1.6-1.4 2.6-3.4 2.6-1.8 0-3.2-1-3.5-2.5M16 8.2v2.2M16 21.6v2.2" strokeWidth="1.9" />
      </g>
    </svg>
  );
}

export function XlmMark({ size = 40 }: { size?: number }) {
  return (
    <svg className="coin" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" fill="#f2f3f5" />
      <g fill="none" stroke="#000" strokeWidth="2.1" strokeLinecap="round">
        <path d="M7.7 14.9a8.4 8.4 0 0 1 13.9-5.2M24.3 17.1a8.4 8.4 0 0 1-13.9 5.2" />
        <path d="M6.2 19.6 25.8 9.6M6.2 22.4 25.8 12.4" />
      </g>
    </svg>
  );
}

export function EurcMark({ size = 40 }: { size?: number }) {
  return (
    <svg className="coin" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="16" fill="#2775ca" />
      <g fill="none" stroke="#fff" strokeWidth="1.9" strokeLinecap="round">
        <path d="M12.4 5.6a11 11 0 0 0 0 20.8M19.6 5.6a11 11 0 0 1 0 20.8" />
        {/* The euro sign. */}
        <path d="M20 11.3a5.2 5.2 0 1 0 0 9.4M10 14.6h7M10 17.4h6" />
      </g>
    </svg>
  );
}

export const CoinMark = ({ coin, size }: { coin: Coin; size?: number }) => {
  const Mark = coin === "XLM" ? XlmMark : coin === "EURC" ? EurcMark : UsdcMark;
  return <Mark {...(size ? { size } : {})} />;
};
