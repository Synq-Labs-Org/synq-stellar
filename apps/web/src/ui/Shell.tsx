/** The parts of the frame: a phone's way back, a group's header with its sections, and the words for its money actions. */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Route } from "../App.tsx";
import type { Tab } from "../views/Group.tsx";
import { Icon } from "./icons.tsx";
import { useAssetKind } from "../lib/asset-groups-known.ts";
import "../styles/shell.css";

/** Each section in the header, and the routes it stands for. */
type Item = readonly [Tab, string, readonly Tab[]];
const DECIDING: readonly Tab[] = ["mandate", "preferences", "moves"];
const MONEY: readonly Tab[] = ["vault", "funding"];

/** The sections of a group as its header names them, each with the routes it stands for. */
const HEAD: readonly Item[] = [
  ["chat", "Chat", ["chat"]],
  ["map", "Map", ["map"]],
  ["vault", "Money", MONEY],
  ["mandate", "Decisions", DECIDING],
  ["strategies", "Strategies", ["strategies"]],
  ["activity", "Activity", ["activity"]],
  ["members", "Members", ["members"]],
];

type Parent = { href: string; name?: string };

/**
 * Where a phone's way back leads from each page: the page it was opened from, or the list of chats. An invoice's business
 * is not in its address, so that page keeps its own link and the header offers none.
 */
export function parentOf(route: Route): Parent | null {
  const wallet: Parent = { href: "#/wallet", name: "Wallet" };
  const account: Parent = { href: "#/account", name: "Account" };
  if (route.view === "wallet") {
    if (route.page === "home" || route.page === "private") return { href: route.page === "private" ? "#/wallet" : "#/" };
    return route.page === "swap" && route.id ? { href: "#/wallet/swap", name: "swaps" } : wallet;
  }
  if (route.view === "security" || route.view === "services" || route.view === "alerts") return account;
  if (route.view === "business") return { href: "#/business", name: "your businesses" };
  if (route.view === "new-invoice") return { href: `#/business/${route.businessId}`, name: "the business" };
  if (route.view === "invoice") return null;
  if (route.view === "invoice-receipt") return { href: `#/invoices/${route.invoiceId}`, name: "the invoice" };
  return { href: "#/" };
}

/** The header of a phone's page that is neither the list of chats nor a group. */
export function SlimHeader({ route }: { route: Route }) {
  const parent = parentOf(route);
  return (
    <header className="slim">
      {parent && <a className="slim-back" href={parent.href} aria-label={parent.name && `Back to ${parent.name}`}><Icon name="left" />Back</a>}
      <span className="wordmark">Sync</span>
      <span className="badge">Testnet</span>
    </header>
  );
}

/**
 * The top of a group's page: its name, and its sections as quiet text tabs. On a phone there is a way back to the list
 * of chats, and the sections scroll in a row of their own.
 */
export function GroupHeader({ groupId, name, tab, actions, needsYes = false }: {
  groupId: string; name: ReactNode; tab: Tab; actions?: ReactNode;
  /** New rules wait for the reader: an amber dot on Decisions. */
  needsYes?: boolean;
}) {
  const row = useRef<HTMLElement>(null);
  // On a narrow screen the section on show is brought into the row.
  useEffect(() => {
    const nav = row.current;
    const on = nav?.querySelector<HTMLElement>("[aria-current]");
    if (nav && on) nav.scrollLeft = Math.max(0, on.offsetLeft - nav.offsetLeft - 20);
  }, [tab]);
  // Where the name would be cut, a status that is written out shrinks to its mark first. Its words stay for those who listen.
  const head = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const fit = (): void => {
    const box = head.current;
    const heading = title.current;
    if (!box || !heading) return;
    delete box.dataset.tight;
    if (heading.scrollWidth > heading.clientWidth) box.dataset.tight = "";
  };
  useLayoutEffect(fit);
  useEffect(() => {
    const frame = head.current?.parentElement;
    if (!frame || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(fit);
    watch.observe(frame);
    void document.fonts?.ready.then(fit);
    return () => watch.disconnect();
  }, []);
  return (
    <header ref={head} className="group-head">
      <a className="group-back" href="#/" aria-label="Back to your chats"><Icon name="left" size={18} /></a>
      <h1 ref={title} title={typeof name === "string" ? name : undefined}><bdi>{name}</bdi></h1>
      <span className="badge group-testnet">Testnet</span>
      {actions && <div className="group-actions">{actions}</div>}
      <nav ref={row} className="group-tabs" aria-label="Group sections">
        {HEAD.map(([to, label, covers]) => (
          <a key={to} href={`#/g/${groupId}/${to}`} aria-current={to === tab ? "page" : covers.includes(tab) ? "true" : undefined}>
            {label}
            {needsYes && to === "mandate" && <><span className="tab-dot" aria-hidden="true" /><span className="sr-only">, new rules need your yes</span></>}
          </a>
        ))}
      </nav>
    </header>
  );
}

/**
 * The words and addresses for putting money into a group and taking it out. A group that holds USDC, XLM or both says
 * what its own pages say, and leaving opens its own form.
 */
export function useMoneyLinks(groupId: string | null): { add: { label: string; href: string }; leave: { label: string; href: string } } {
  const coins = useAssetKind(groupId);
  const link = (t: Tab): string => `#/g/${groupId}/${t}`;
  return {
    add: { label: coins ? "Add money" : "Deposit", href: link("funding") },
    leave: { label: coins ? "Take out" : "Withdraw", href: coins ? `${link("vault")}?leave` : link("vault") },
  };
}
