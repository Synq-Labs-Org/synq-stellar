/**
 * The pay link in the browser: making one for a part of a bill, and paying one with no account.
 *
 * A link is `#/pay/<token>.<digest>`. Both stay after the #, so no server is sent them with the page. The digest is of
 * the words the link was made with (who is paid, how much, what for): the payer's page recomputes it, so a payee, an
 * amount or a name changed on the way is refused. The wallet is asked only after its transaction was decoded here and
 * found to move exactly that.
 */
import { decodeLinkTerms, type GuestTxDto, type LinkTerms } from "@sync-stellar/schemas";
import { api } from "./api.ts";
import { checkGuestMove, sha256Hex, type GuestPaymentCheck } from "./invoices.ts";
import { TESTNET_NETWORK_ID } from "./network.ts";
import { assetOf } from "./requests.ts";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export interface HeldLink { token: string; digest: string }
let held: HeldLink | null = null;

/** Reads the link from the page's fragment and takes it out of the address bar and the history at once. */
export function takePayLink(loc: Pick<Location, "hash" | "pathname" | "search"> = location,
  hist: Pick<History, "replaceState"> = history): HeldLink | null {
  const found = /^#\/?pay\/(.+)$/.exec(loc.hash);
  if (!found) return held ?? unsettled();
  const [token, digest] = found[1]!.split(/[/?&]/)[0]!.split(".");
  held = token && digest && TOKEN.test(token) && DIGEST.test(digest) ? { token, digest } : null;
  hist.replaceState(null, "", `${loc.pathname}${loc.search}#/pay`);
  return held;
}
export const forgetPayLink = (): void => { held = null; };

/**
 * The link of a payment that was signed here and whose end isn't known yet, kept for this tab alone, so that a reload
 * looks the payment up instead of losing it. Null once it is settled.
 */
const UNSETTLED = "sync.paylink.unsettled";
export function keepUnsettledLink(link: HeldLink | null): void {
  try { if (link) sessionStorage.setItem(UNSETTLED, JSON.stringify(link)); else sessionStorage.removeItem(UNSETTLED); } catch { /* a private window keeps nothing */ }
}
function unsettled(): HeldLink | null {
  try {
    const found = JSON.parse(sessionStorage.getItem(UNSETTLED) ?? "null") as Partial<HeldLink> | null;
    return found && TOKEN.test(found.token ?? "") && DIGEST.test(found.digest ?? "") ? { token: found.token!, digest: found.digest! } : null;
  } catch {
    return null;
  }
}

export const payLinkUrl = (link: HeldLink, origin = location.origin, pathname = location.pathname): string =>
  `${origin}${pathname}#/pay/${link.token}.${link.digest}`;

export interface LinkWords { problems: string[]; terms: LinkTerms | null }

/** What the server sent is shown only if it is what the link was made with. */
export async function verifyPayLink(terms: string, digest: string): Promise<LinkWords> {
  const refused = (problem: string): LinkWords => ({ problems: [problem], terms: null });
  if (await sha256Hex(terms) !== digest) return refused("This is not what the link was made for. Don't pay it.");
  let read: LinkTerms;
  try {
    read = decodeLinkTerms(terms);
  } catch {
    return refused("This link can't be read.");
  }
  if (read.networkId !== TESTNET_NETWORK_ID) return refused("This link is for another network.");
  if (!assetOf(read.assetId)) return refused("This link asks for a coin this page can't check.");
  return { problems: [], terms: read };
}

/** Before a wallet is asked, and again on what it signed. */
export async function checkPayLinkTx(tx: GuestTxDto, terms: LinkTerms, from: string, now = Date.now()): Promise<GuestPaymentCheck> {
  const check = await checkGuestMove(tx, {
    recipient: { kind: terms.to.startsWith("C") ? "CONTRACT_C" : "CLASSIC_G", address: terms.to },
    assetId: terms.assetId, amountAtoms: terms.amountAtoms, reference: terms.reference,
  }, from, now, "request");
  if (Date.parse(tx.validUntil) > Date.parse(terms.expiresAt)) check.problems.push("The transaction would outlast the link.");
  return check.problems.length ? { problems: check.problems, details: null } : check;
}

/**
 * A new link for a part, returned only if it asks for this person's own account and the part's own amount. It replaces
 * any earlier one, so keep it: the server never shows it again.
 */
export async function makePayLink(part: { id: string; amountAtoms: string; assetId: string }, ownAccount: string, origin?: string, pathname?: string):
  Promise<{ url: string; expiresAt: string }> {
  const made = await api("newPayLink", { params: { id: part.id }, body: {} });
  const digest = await sha256Hex(made.terms);
  const words = await verifyPayLink(made.terms, digest);
  if (!words.terms || words.terms.to !== ownAccount || words.terms.partId !== part.id || words.terms.amountAtoms !== part.amountAtoms
    || words.terms.assetId !== part.assetId) throw new Error("PAY_LINK_WRONG");
  return { url: payLinkUrl({ token: made.token, digest }, origin, pathname), expiresAt: made.expiresAt };
}

// ---- The links this device made, so that copying one again doesn't switch off the one already sent ----

const KEPT = "sync.bill.link.";
export function keptPayLink(partId: string, expiresAt: string | null): string | null {
  try {
    const found = JSON.parse(localStorage.getItem(KEPT + partId) ?? "null") as { url?: unknown; expiresAt?: unknown } | null;
    // Only the link the server says is the live one.
    return found && found.expiresAt === expiresAt && typeof found.url === "string" ? found.url : null;
  } catch {
    return null;
  }
}
export function keepPayLink(partId: string, link: { url: string; expiresAt: string }): void {
  try { localStorage.setItem(KEPT + partId, JSON.stringify(link)); } catch { /* a private window keeps nothing: the next copy makes a new one */ }
}
