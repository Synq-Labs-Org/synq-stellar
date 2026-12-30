/**
 * The "Who can see this" button and its card. It only reads, and only while the card is open; the page under it stays as
 * it is, so a half-filled payment or an approval under way is never touched. Every word is in `words.ts`.
 */
import { useState } from "react";
import type { PaymentDto } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { assistant } from "../../lib/assistant.ts";
import { useResource } from "../../lib/hooks.ts";
import { money, paid, payeeName } from "../../lib/payments.ts";
import { Orb } from "../../ui/Orb.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import * as words from "./words.ts";
import type { Ai, Line, Others, Said, Stage, To } from "./words.ts";
import "./who-sees.css";

export type About =
  /**
   * `address` is the payee's, to tell a payment into your own account apart. `personId`: a contact whose name is read
   * here. `link`: the page offers the ledger's.
   */
  | { kind: "payment"; to: To; address?: string; personId?: string; stage: Stage; amount: string; wallet: boolean; link?: boolean }
  | { kind: "deposit"; groupId: string; amount: string; stage: Stage; wallet: boolean; link?: boolean }
  /** `unset`: made to hold coins and not set up. */
  | { kind: "group"; groupId: string; me: string; unset: boolean }
  | { kind: "ask"; groupId: string; me: string; only: boolean }
  | { kind: "join"; name: string }
  | { kind: "contact"; name: string; open: boolean }
  | { kind: "cross"; into: "you" | "group" };

/** The card's case for one payment or deposit of the reader's own. `invoice`: it pays a business's invoice. */
export function paymentAbout(payment: PaymentDto, { stage, invoice, link = false }: { stage: Stage; invoice: boolean; link?: boolean }): About {
  const amount = money(paid(payment));
  const wallet = payment.source.type === "WALLET";
  if (payment.kind === "GROUP_DEPOSIT" && payment.payee.groupId) return { kind: "deposit", groupId: payment.payee.groupId, amount, stage, wallet, link };
  const name = payeeName(payment);
  const to: To = invoice ? { type: "BUSINESS", name } : payment.payee.type === "PERSON" ? { type: "PERSON", name } : { type: "ADDRESS" };
  return { kind: "payment", to, address: payment.payee.address, stage, amount, wallet, link };
}

export function WhoSees({ about, compact = false }: { about: About; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={compact ? "icon-button who-button compact" : "who-button"} aria-haspopup="dialog"
        {...(compact ? { "aria-label": words.BUTTON, title: words.BUTTON } : {})} onClick={() => setOpen(true)}>
        <Glyph face="eye" />{!compact && words.BUTTON}
      </button>
      {open && <Card about={about} onClose={() => setOpen(false)} />}
    </>
  );
}

function Card({ about, onClose }: { about: About; onClose: () => void }) {
  const said = useSaid(about);
  return (
    <Sheet title={words.BUTTON} onClose={onClose}>
      <div className="who-card">
        <p className="who-sub"><bdi>{said.subtitle}</bdi></p>
        <ul className="who-list">
          {said.lines.map((line) => <Row key={line.face} line={line} />)}
        </ul>
        {said.foot && <p className="who-foot">{said.foot}</p>}
      </div>
    </Sheet>
  );
}

function Row({ line }: { line: Line }) {
  return (
    <li data-mark={line.mark}>
      <span className="who-mark" aria-hidden="true">
        {line.face === "sync" ? <Orb look="silver" size={28} />
          : line.names?.length ? <span className="who-initials">{line.names.slice(0, 2).map((name, i) => <span key={i}>{[...name.trim()][0]?.toUpperCase()}</span>)}</span>
          : <Glyph face={line.face === "people" ? "person" : line.face} />}
      </span>
      <div>
        <h3><bdi>{line.who}</bdi><span className="sr-only">. {words.MARK_WORDS[line.mark]}</span></h3>
        <p>{line.text}</p>
      </div>
    </li>
  );
}

const PATHS = {
  eye: "M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z",
  anyone: "M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8zM1.8 8h12.4M8 1.8c-3.4 3.4-3.4 9 0 12.4M8 1.8c3.4 3.4 3.4 9 0 12.4",
  person: "M8 2.5a2.75 2.75 0 1 0 0 5.5 2.75 2.75 0 0 0 0-5.5zM2.5 14c0-2.9 2.4-4.6 5.5-4.6s5.5 1.7 5.5 4.6",
  ai: "M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4z",
  link: "M6.5 3.5h-3v9h9v-3M9 2.5h4.5V7M13.5 2.5 7.5 8.5",
  circle: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z",
} as const;

function Glyph({ face }: { face: keyof typeof PATHS }) {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
      <path d={PATHS[face]} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The words for this case, with what has to be read for them: the members, and whether the AI is on. */
function useSaid(about: About): Said {
  const groupId = "groupId" in about ? about.groupId : null;
  const server = useResource("capabilities", (signal) => api("capabilities", { signal }));
  const found = server.data?.capabilities.some((c) => c.capability === "assistant" && c.status === "ENABLED");
  const off = found === false;
  const group = useResource(`who-group-${groupId}`, async (signal) => (groupId ? api("getGroup", { params: { id: groupId }, signal }) : null));
  const status = useResource(`who-ai-${groupId}-${!!found}`, async (signal) => (groupId && found ? assistant.groupStatus(groupId, signal) : null));
  const own = about.kind === "payment" && about.wallet && about.to.type === "ADDRESS";
  const balances = useResource(`who-own-${own}`, async (signal) => (own ? api("myBalances", { signal }) : null));

  const anywhere: Ai = off ? "off" : server.loading && !server.data ? "reading" : server.error ? "unread" : "on";
  const here = ((): Ai => {
    if (anywhere !== "on") return anywhere;
    if (status.error) return "unread";
    const read = status.data;
    if (!read?.group) return "reading";
    if (!read.available) return "off";
    if (!read.group.allowed || !read.group.on) return "group-off";
    return !read.group.consented || read.me.switch === "OFF" ? "no-yes" : "on";
  })();

  const profile = useResource(`who-me-${about.kind}`, async (signal) => (about.kind === "deposit" ? api("me", { signal }) : null));
  const me = "me" in about ? about.me : profile.data?.userId ?? null;
  const personId = about.kind === "payment" ? about.personId ?? null : null;
  const people = useResource(`who-person-${personId}`, async (signal) => (personId ? api("people", { signal }) : null));
  const others: Others = group.data ? group.data.members.filter((m) => m.userId !== me).map((m) => m.displayName) : group.error ? "unread" : null;
  const name = group.data?.group.name ?? "the group";

  switch (about.kind) {
    case "payment": {
      const contact = people.data?.contacts.find((c) => c.userId === personId)?.displayName;
      const to: To = own && about.address && balances.data?.account?.address === about.address ? { type: "SELF" }
        : contact && about.to.type === "PERSON" ? { type: "PERSON", name: contact } : about.to;
      return words.payment({ to, stage: about.stage, amount: about.amount, wallet: about.wallet, ai: anywhere, link: !!about.link });
    }
    // Without knowing who the reader is, their own name would stand among the others.
    case "deposit": return words.deposit({ name, amount: about.amount, stage: about.stage, wallet: about.wallet, link: !!about.link, ai: here, others: me ? others : profile.error ? "unread" : null });
    case "group": return words.group({ name, others, ai: here, unset: about.unset });
    case "ask": return words.ask({ name, others, ai: here, only: about.only });
    case "join": return words.join({ name: about.name, ai: anywhere });
    case "contact": return words.contact({ name: about.name, open: about.open, ai: anywhere });
    case "cross": return words.cross({ into: about.into, ai: anywhere });
  }
}
