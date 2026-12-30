/** SHA-256 of "Test SDF Network ; September 2015". The app signs for no other network. */
export const TESTNET_NETWORK_ID = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export const networkName = (networkId: string): string =>
  networkId === TESTNET_NETWORK_ID ? "Stellar testnet" : "Unrecognised network";

/** Stellar transactions only. Source-chain hashes of a bridge transfer are not Stellar hashes. */
export const explorerTx = (hash: string): string | null =>
  /^[0-9a-f]{64}$/.test(hash) ? `https://stellar.expert/explorer/testnet/tx/${hash}` : null;

export function dateTime(value: string | number | Date): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}
/** For reading beside a message, in the reader's own time. The full UTC time goes in the element's title. */
export function shortTime(value: string | number | Date, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const before = new Date(now);
  before.setDate(before.getDate() - 1);
  if (date.toDateString() === before.toDateString()) return `Yesterday ${time}`;
  const year = date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...year })}, ${time}`;
}
export const fromUnix = (seconds: string): string => dateTime(Number(seconds) * 1000);
