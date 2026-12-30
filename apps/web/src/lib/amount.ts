/** Amounts are integers of atoms throughout; a decimal is only ever a display or an input form. */
export const USDC_DECIMALS = 7;
const I128_MAX = (1n << 127n) - 1n;

/** Null unless the text is an exact non-negative decimal with at most `decimals` places that fits i128. */
export function parseDecimal(text: string, decimals: number): bigint | null {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(text.trim());
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  const value = BigInt(match[1] + (match[2] ?? "").padEnd(decimals, "0"));
  return value > I128_MAX ? null : value;
}

export function formatAtoms(atoms: string | bigint, decimals: number): string {
  const digits = BigInt(atoms).toString().padStart(decimals + 1, "0");
  if (decimals === 0) return digits;
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : "");
}

export const usdc = (atoms: string | bigint): string => `${formatAtoms(atoms, USDC_DECIMALS)} USDC`;
/** For reading at a glance: whole units grouped in threes. Never parsed back. */
export const grouped = (atoms: string | bigint): string => {
  const [whole = "0", fraction] = formatAtoms(atoms, USDC_DECIMALS).split(".");
  return whole.replace(/\B(?=([0-9]{3})+$)/g, ",") + (fraction ? `.${fraction}` : "");
};
/** A rate above nothing and under a hundredth of a percent must not read as 0%. */
export const percent = (bps: number): string => (bps > 0 && bps < 1 ? "less than 0.01%" : `${formatAtoms(BigInt(Math.floor(bps)), 2)}%`);
