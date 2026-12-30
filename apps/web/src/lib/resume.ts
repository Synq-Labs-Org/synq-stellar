/**
 * What a page needs to carry on after a reload, and nothing that acts by itself: opening, reloading or coming back
 * online only ever reads what the server holds.
 *
 * An invite token arrives after `#`. It is taken out of the address bar and the history entry at once and kept for this
 * tab only, so that a reload or a sign-up still has it.
 */
const KEY = "sync.invite";
const INVITE = /^#\/?invite\/([A-Za-z0-9_-]{43})(\?.*)?$/;
const BARE = "#/invite";

let held: string | null = null;
const read = (): string | null => {
  try { return sessionStorage.getItem(KEY) ?? held; } catch { return held; }
};

/** Takes a token out of the address bar, if one is there. Safe to call as often as wanted. */
export function takeInvite(): void {
  const found = INVITE.exec(location.hash);
  if (!found) return;
  held = found[1]!;
  try { sessionStorage.setItem(KEY, held); } catch { /* held for this page only */ }
  history.replaceState(history.state, "", `${location.pathname}${location.search}${BARE}`);
}

/** The route the app is on: the address bar's, with a held token put back where the router reads it. */
export function currentHash(): string {
  takeInvite();
  const token = location.hash === BARE ? read() : null;
  return token ? `${BARE}/${token}` : location.hash;
}

/** On sign out: the next person in this tab is shown nobody's invite. */
export function forgetInvite(): void {
  held = null;
  try { sessionStorage.removeItem(KEY); } catch { /* nothing was kept */ }
}
