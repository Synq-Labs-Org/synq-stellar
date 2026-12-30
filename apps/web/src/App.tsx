import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { api, ApiFailure, setSessionLostHandler } from "./lib/api.ts";
import { useResource } from "./lib/hooks.ts";
import { clearOperations, operationsBelongTo } from "./lib/operations.ts";
import { forgetCheckoutToken, hasCheckoutToken, takeCheckoutToken } from "./lib/invoices.ts";
import type { SessionResponse } from "./types.ts";
import { Failure, Notice } from "./ui/components.tsx";
import { useNarrow } from "./lib/media.ts";
import { rememberGroups } from "./lib/group-look.ts";
import { OneOrbProvider } from "./ui/OneOrb.tsx";
import { SlimHeader } from "./ui/Shell.tsx";
import { Sidebar } from "./ui/Sidebar.tsx";
import { ViewBoundary } from "./ui/ViewBoundary.tsx";
import { isUnnamedMember } from "./lib/signIn.ts";
import { ClosedUnsigned } from "./views/asset-groups/Approval.tsx";
import { Account } from "./views/Account.tsx";
import { AskForMoney } from "./views/AskForMoney.tsx";
import { Auth } from "./views/Auth.tsx";
import { ChooseProfile } from "./views/ChooseProfile.tsx";
import { ClosingBanner } from "./views/closing/ClosingBanner.tsx";
import { GroupView, TABS, type Tab } from "./views/Group.tsx";
import { Groups } from "./views/Groups.tsx";
import { NewGroupFlow } from "./views/new-group/Flow.tsx";
import { HeldPage } from "./views/asset-groups/Held.tsx";
import { ChooseUsername } from "./views/ChooseUsername.tsx";
import { DirectChat } from "./views/DirectChat.tsx";
import { InvitedBy } from "./views/InvitedBy.tsx";
import { People } from "./views/People.tsx";
import { ProfilePhoto } from "./views/ProfilePhoto.tsx";
import { usePeople } from "./lib/usePeople.ts";
import { Passkeys } from "./views/Passkeys.tsx";
import { Security } from "./views/Security.tsx";
import { Services } from "./views/Services.tsx";
import { WatchNotices } from "./views/WatchNotices.tsx";
import { NoWalletBanner, SetUpPayments } from "./views/SetUpPayments.tsx";
import { clearPaymentMemory } from "./lib/asked.ts";
import { forgetTypedRules } from "./lib/draft-typed.ts";
import { useInvoicing } from "./lib/invoicing.ts";
import { forgetAlerts } from "./lib/alerts.ts";
import { currentHash, forgetInvite } from "./lib/resume.ts";
import { forgetPrivateOnSignOut } from "./lib/private/forget.ts";
import { PaymentView } from "./views/Payment.tsx";
import { ReceiptPage, RequestPage } from "./views/Requests.tsx";
import { SwapView } from "./views/swaps/Swap.tsx";
import { Send } from "./views/Send.tsx";
import { Wallet } from "./views/Wallet.tsx";
import { Wallets } from "./views/Wallets.tsx";
import { AlertsPage } from "./views/safety/AlertsPage.tsx";
import { WakeHost } from "./views/safety/WakeHost.tsx";
import { PasskeyNudge } from "./views/safety/PasskeyNudge.tsx";
import { BusinessView } from "./views/business/BusinessPage.tsx";
import { Businesses } from "./views/business/Businesses.tsx";
import { CheckoutPage, GuestCheckout } from "./views/business/Checkout.tsx";
import { InvoiceView } from "./views/business/InvoicePage.tsx";
import { InvoiceReceipt } from "./views/business/InvoiceReceipt.tsx";
import { NewInvoice } from "./views/business/NewInvoice.tsx";
import { AssistantOn, WishesOn } from "./lib/assistant.ts";
import type { Private } from "./lib/private/hooks.ts";
import { PrivateContext } from "./views/private/context.ts";
import { PrivateHost } from "./views/private/Host.tsx";
import { GuestPay } from "./views/split/GuestPay.tsx";
import { ProofCheck } from "./views/proof/ProofCheck.tsx";
import { PrivatePage } from "./views/private/PrivatePage.tsx";
import { parseBusinessRoute, type BusinessRoute } from "./views/business/routes.ts";
import { GoalPage } from "./views/goals/GoalPage.tsx";
// One file of page styles for each area, after the shared ones.
import "./styles/entry.css";
import "./styles/decisions.css";
import "./styles/money.css";
import "./styles/strategies.css";
import "./styles/activity.css";
import "./styles/account.css";

export type Route =
  | BusinessRoute
  | { view: "home" }
  /** Starting a group. With an id: the group is made, and people are being added. */
  | { view: "new"; groupId: string | null }
  | { view: "services" }
  /** A pay link and a payment proof: both open with no account. */
  | { view: "pay" }
  | { view: "proof" }
  | { view: "account" }
  | { view: "security" }
  | { view: "alerts" }
  | { view: "setup"; welcome: boolean }
  | { view: "invite"; token: string }
  | { view: "people"; chatId: string | null }
  /** `id`: the contact to send to, or the payment. */
  | { view: "wallet"; page: "home" | "send" | "ask" | "payment" | "wallets" | "request" | "receipt" | "swap" | "private"; id: string | null }
  | { view: "group"; groupId: string; tab: Tab }
  /** A group the reader has left and still has money in. */
  | { view: "held"; groupId: string }
  | { view: "goal"; goalId: string };

export function parseRoute(hash: string): Route {
  const [path = ""] = hash.replace(/^#\/?/, "").split("?");
  const [head, first, second] = path.split("/");
  const business = parseBusinessRoute(path);
  if (business) return business;
  if (head === "new") return { view: "new", groupId: first && /^[0-9a-f-]{36}$/.test(first) ? first : null };
  if (head === "services") return { view: "services" };
  if (head === "pay") return { view: "pay" };
  if (head === "proof") return { view: "proof" };
  if (head === "account") return { view: "account" };
  if (head === "security") return { view: "security" };
  if (head === "alerts") return { view: "alerts" };
  if (head === "setup") return { view: "setup", welcome: first === "welcome" };
  if (head === "invite" && first && /^[A-Za-z0-9_-]{43}$/.test(first)) {
    return { view: "invite", token: first };
  }
  if (head === "wallet") {
    if (first === "private") return { view: "wallet", page: "private", id: path.split("/").slice(2).join("/") || null };
    if (first === "payments" && /^[0-9a-f]{64}$/.test(second ?? "")) return { view: "wallet", page: "payment", id: second! };
    if ((first === "requests" || first === "receipts") && /^[0-9a-f-]{36}$/.test(second ?? "")) {
      return { view: "wallet", page: first === "requests" ? "request" : "receipt", id: second! };
    }
    if (first === "swap") return { view: "wallet", page: "swap", id: /^[0-9a-f]{64}$/.test(second ?? "") ? second! : null };
    if (first === "send") return { view: "wallet", page: "send", id: /^[0-9a-f-]{36}$/.test(second ?? "") ? second! : null };
    if (first === "ask") return { view: "wallet", page: "ask", id: null };
    return { view: "wallet", page: first === "wallets" ? "wallets" : "home", id: null };
  }
  if (head === "people") return { view: "people", chatId: first === "chat" && /^[0-9a-f-]{36}$/.test(second ?? "") ? second! : null };
  if (head === "g" && first && /^[0-9a-f-]{36}$/.test(first)) {
    return { view: "group", groupId: first, tab: TABS.find((t) => t === second) ?? "chat" };
  }
  if (head === "goal" && /^[0-9a-f]{64}$/.test(first ?? "")) return { view: "goal", goalId: first! };
  if (head === "held" && first && /^[0-9a-f-]{36}$/.test(first)) return { view: "held", groupId: first };
  return { view: "home" };
}

const subscribe = (listener: () => void): (() => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};

/** The address the app is on. A checkout token is taken out of the address bar before anything else reads it. */
const address = (): string => { takeCheckoutToken(); return currentHash(); };

/**
 * Where a missing account stands in the way: the wallet with Receive and paying, adding and taking out a group's money,
 * and the passkeys page, which needs one too. Elsewhere the notice is left off.
 */
const needsAccount = (route: Route): boolean =>
  ["wallet", "account", "checkout", "invoice"].includes(route.view)
  || (route.view === "group" && (route.tab === "funding" || route.tab === "vault"));

function Workspace({ session, lost, onProfileDone, onSignOut }: {
  session: SessionResponse;
  lost?: string | undefined;
  onProfileDone: (next: { displayName: string; username: string | null }) => void;
  onSignOut: () => void;
}) {
  const hash = useSyncExternalStore(subscribe, address);
  const route = parseRoute(hash);
  // A member created by email or wallet has no username or chosen name yet: finish profile first.
  const needsProfile = isUnnamedMember(session.user);
  // Nothing announces a group's new message to the list, so it is read again as often as the notices are.
  const groups = useResource("groups", (signal) => api("listGroups", { signal }), 30000);
  const reload = groups.reload;
  const listedGroups = groups.data?.groups;
  useEffect(() => { if (listedGroups) rememberGroups(listedGroups); }, [listedGroups]);
  const people = usePeople();
  const notices = useResource("notices", (signal) => api("paymentNotices", { signal }), 30000, people.data?.cursor ?? "");
  const me = useResource("me", (signal) => api("me", { signal }));
  // The Business link shows only where the server says invoicing is on; the screens ask the server either way.
  const capabilities = useResource("capabilities", (signal) => api("capabilities", { signal }));
  const business = useInvoicing(capabilities.data);
  const sync = !!capabilities.data?.capabilities.some((c) => c.capability === "assistant" && c.status === "ENABLED");
  const wishes = !!capabilities.data?.capabilities.some((c) => c.capability === "wishes" && c.status === "ENABLED");
  // A name chosen here shows before the profile is read again.
  const [chosen, setChosen] = useState<string | null>(null);
  const username = chosen ?? me.data?.username ?? session.user.username;
  const group = route.view === "group" ? route : null;
  const narrow = useNarrow();
  // Private money is asked about only once a page that shows a way into it has been opened, and then kept.
  const [privateWallet, setPrivateWallet] = useState<Private | null>(null);
  const [privateWanted, setPrivateWanted] = useState(false);
  const needsPrivate = route.view === "wallet" || route.view === "group" || (route.view === "people" && !!route.chatId);
  if (needsPrivate && !privateWanted) setPrivateWanted(true);
  const privatePage = route.view === "wallet" && route.page === "private" && !privateWallet?.absent;
  // A phone has no room beside the page: the list of chats is the home screen, and the other pages lead back to it.
  const listed = !narrow || route.view === "home";
  const inBusiness = ["businesses", "business", "new-invoice", "invoice", "invoice-receipt"].includes(route.view);
  const place = route.view === "people" ? (route.chatId ? null : "contacts" as const)
    : inBusiness ? "business" as const
      : route.view === "wallet" || route.view === "account" || route.view === "security" || route.view === "services" ? route.view : null;

  if (needsProfile && !chosen) {
    return (
      <ChooseProfile
        invite={route.view === "invite" ? route.token : null}
        onComplete={(profile) => {
          forgetInvite();
          setChosen(profile.username);
          me.set(profile);
          onProfileDone({ displayName: profile.displayName, username: profile.username });
          // A wallet is offered once, here, and may be put off; somebody on the way to paying is not stopped.
          if (hasCheckoutToken()) location.hash = "#/checkout";
          else location.hash = "#/setup/welcome";
        }}
        onSignOut={onSignOut}
      />
    );
  }

  // Making a wallet and connecting one take the whole window: one thing to do, and a way out.
  if (route.view === "setup") {
    return <main id="main"><SetUpPayments userId={session.user.id} name={session.user.displayName} welcome={route.welcome} /></main>;
  }
  if (route.view === "wallet" && route.page === "wallets") return <main id="main"><Wallets people={people} /></main>;

  return (
    <PrivateContext.Provider value={privateWallet}>
    <OneOrbProvider>
    {privateWanted && <PrivateHost userId={session.user.id} onChange={setPrivateWallet} />}
    <div className="shell" data-tab={group?.tab ?? route.view} data-group={group ? "" : undefined}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      {listed && <Sidebar session={session} groups={groups} people={people} groupId={group?.groupId ?? null} chatId={route.view === "people" ? route.chatId : null}
        at={place} photo={me.data ?? null} business={business === false ? null : { pending: business === null }} notices={notices.data?.unread ?? 0} onSignOut={onSignOut} />}
      {!listed && !group && route.view !== "new" && !privatePage && (
        <SlimHeader route={route} />
      )}
      <main id="main" tabIndex={-1}>
        {needsAccount(route) && !privatePage && <Account />}
        {!username && ["home", "people", "account", "invite"].includes(route.view) && (
          <ChooseUsername userId={session.user.id} lost={lost} onChosen={(name) => { setChosen(name); me.reload(); }} />
        )}
        {route.view !== "security" && <ClosingBanner at={hash.split("?")[0]!} />}
        <ClosedUnsigned />
        <WakeHost />
        {route.view === "home" && <PasskeyNudge userId={session.user.id} groups={groups.data?.groups.length ?? null} />}
        <WatchNotices />
        <ViewBoundary at={hash.split("?")[0]!}>
          {route.view === "group" && <AssistantOn.Provider value={sync}><WishesOn.Provider value={wishes}><GroupView key={route.groupId} groupId={route.groupId} tab={route.tab} me={session.user.id} onAccessLost={reload} people={people} /></WishesOn.Provider></AssistantOn.Provider>}
          {route.view === "invite" && <InvitedBy key={route.token} token={route.token} onChanged={people.reload} />}
          {route.view === "people" && (route.chatId
            ? <DirectChat key={route.chatId} chatId={route.chatId} me={session.user.id} people={people} />
            : <People people={people} me={session.user.id} onJoined={reload} />)}
          {route.view === "services" && <Services />}
          {route.view === "security" && <Security onSignOut={onSignOut} />}
          {route.view === "businesses" && <Businesses />}
          {route.view === "business" && <BusinessView key={route.businessId} id={route.businessId} />}
          {route.view === "new-invoice" && <NewInvoice key={route.businessId} businessId={route.businessId} />}
          {route.view === "invoice" && <InvoiceView key={route.invoiceId} id={route.invoiceId} />}
          {route.view === "invoice-receipt" && <InvoiceReceipt key={route.paymentId} invoiceId={route.invoiceId} paymentId={route.paymentId} />}
          {route.view === "checkout" && <CheckoutPage member />}
          {route.view === "wallet" && (route.page === "payment" ? <PaymentView key={route.id} id={route.id!} />
            : route.page === "send" ? <Send key={route.id} people={people} toUser={route.id} />
            : route.page === "ask" ? <AskForMoney people={people} />
            : route.page === "request" ? <RequestPage key={route.id} id={route.id!} people={people} />
            : route.page === "swap" ? <SwapView id={route.id} />
            : route.page === "receipt" ? <ReceiptPage key={route.id} id={route.id!} people={people} />
            : privatePage ? privateWallet && <PrivatePage wallet={privateWallet} people={people} at={route.id} />
            : <Wallet people={people} />)}
          {route.view === "account" && <Passkeys session={session} onSignOut={onSignOut}
            profile={me.data ? <ProfilePhoto profile={me.data} onSaved={me.set} />
              : !!me.error && <Notice tone="warn">Your profile and photo cannot be read just now. <button type="button" className="link" onClick={me.reload}>Try again</button></Notice>} />}
          {route.view === "alerts" && <AlertsPage />}
          {route.view === "held" && <HeldPage key={route.groupId} groupId={route.groupId} />}
          {route.view === "goal" && <GoalPage key={route.goalId} goalId={route.goalId} me={session.user.id} />}
          {route.view === "home" && <><NoWalletBanner /><Groups /></>}
          {route.view === "new" && <NewGroupFlow groupId={route.groupId} me={session.user.id} people={people} onCreated={reload} />}
        </ViewBoundary>
      </main>
    </div>
    </OneOrbProvider>
    </PrivateContext.Provider>
  );
}

export function App() {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [checked, setChecked] = useState(false);
  const [lost, setLost] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const route = parseRoute(useSyncExternalStore(subscribe, address));

  const signedOut = useCallback((why: string | null) => {
    // A checkout link held for a signed-in member does not outlive the session on a shared computer.
    forgetCheckoutToken();
    setSession(null);
    setNotice(why);
  }, []);

  useEffect(() => {
    setSessionLostHandler(() => signedOut("Your session ended. Sign in again."));
    api("authSession").then(
      (s) => { operationsBelongTo(s.user.id); setSession(s); setChecked(true); },
      (failure: unknown) => {
        if (!(failure instanceof ApiFailure && failure.code === "UNAUTHENTICATED")) setError(failure);
        setChecked(true);
      },
    );
  }, [signedOut]);

  if (route.view === "pay") return <GuestPay />;
  if (route.view === "proof") return <ProofCheck />;
  if (!checked) return <p className="pad checking" role="status">Checking your session…</p>;
  // Somebody with a checkout link may pay it without an account.
  if (!session && route.view === "checkout") return <GuestCheckout />;
  if (session) return <Workspace key={session.user.id} session={session} lost={lost}
    onProfileDone={(next) => setSession((prev) => (prev ? { ...prev, user: { ...prev.user, displayName: next.displayName, username: next.username } } : prev))}
    onSignOut={() => {
    clearOperations();
    clearPaymentMemory();
    forgetTypedRules();
    forgetInvite();
    void forgetPrivateOnSignOut();
    void forgetAlerts();
    // A chat or invite address is not left for whoever signs in next.
    history.replaceState(null, "", location.pathname + location.search);
    setLost(undefined);
    signedOut(null);
  }} />;
  return (
    <>
      {error !== null && <div className="banner"><Failure error={error} what="Sign-in" /></div>}
      <Auth notice={notice} invite={route.view === "invite" ? route.token : null} onSignedIn={(s, name) => {
        operationsBelongTo(s.user.id); setError(null); setNotice(null); setLost(name); setSession(s);
        // Signing in from a checkout goes back to it, unless profile setup comes first.
        if (hasCheckoutToken() && !isUnnamedMember(s.user)) location.hash = "#/checkout";
      }} />
    </>
  );
}
