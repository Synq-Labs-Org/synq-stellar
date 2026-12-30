import type { Meta, StoryObj } from "@storybook/react-vite";
import { useSyncExternalStore } from "react";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { view, page } from "../../../.storybook/frames.tsx";
import { LONG_NAME, ok, refused, uuid } from "../../../.storybook/example.ts";
import { money } from "../../../.storybook/money.ts";
import { contactOf, emptyPeople, peopleLive, somePeople } from "../../../.storybook/people.ts";
import { EXAMPLE_PERSON, exampleOn, exampleSnapshots, exampleWith } from "../../lib/private/examples.ts";
import type { Snapshot } from "../../lib/private/types.ts";
import type { PeopleLive } from "../../lib/usePeople.ts";
import { PrivateContext } from "./context.ts";
import { PrivatePage } from "./PrivatePage.tsx";
import { MADE_UP_WORDS, useStandIn, type Behaviour } from "./story-kit.ts";

const ben = contactOf(EXAMPLE_PERSON, "ben", "Ben Example", { chatId: uuid("7") });
const leo = contactOf(uuid("2"), "leo", "Leo Example", { chatId: uuid("6") });
const people = peopleLive({ ...somePeople, contacts: [ben, leo] });
const theirs = [/\/v1\/private\/contacts\/[^/]+\/receiving-key$/, () => new Response(JSON.stringify({
  account: "C".padEnd(56, "A"), owner: "0".repeat(64), viewPublic: "0".repeat(64),
  proof: { kind: "PASSKEY", credentialId: "AQI", clientDataJSON: "AQI", authenticatorData: "AQI", signature: "AQI" },
}), { headers: { "content-type": "application/json" } })] as const;
/** The group in the made-up history: its name and part are read for its place. */
const groups = [ok(/\/v1\/groups$/, { groups: [] }), refused(/\/asset-vault\/balances$/)];
const replies = [theirs, ...groups, ...money()];
const notOn = [refused(/\/v1\/private\/contacts\//, "RESOURCE_NOT_FOUND", 404), ...groups, ...money()];

const calls: string[] = [];
const hashChange = (listener: () => void) => { addEventListener("hashchange", listener); return () => removeEventListener("hashchange", listener); };

/** The page over a made-up wallet, moved by the address as in the app. */
function Shown({ snapshot, at, who = people, behave }: { snapshot: Snapshot; at?: string; who?: PeopleLive; behave?: Behaviour }) {
  const wallet = useStandIn(snapshot, { calls, ...behave });
  const hash = useSyncExternalStore(hashChange, () => location.hash);
  const here = hash.startsWith("#/wallet/private") ? hash.split("/").slice(3).join("/") : at ?? "";
  return <PrivateContext.Provider value={wallet}><PrivatePage wallet={wallet} people={who} at={here} /></PrivateContext.Provider>;
}

const meta = {
  title: "Wallet and payments/Private money",
  component: Shown,
  subcomponents: { PrivatePage },
  args: { snapshot: exampleOn },
  parameters: { ...view({ replies }, 900), docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "Private money as the orb in your own orbit. Each move is a line: solid if anyone sees it, dotted if outsiders don't. Every amount and name here is made up." } } },
  decorators: [page("wallet")],
  beforeEach: () => { calls.length = 0; },
} satisfies Meta<typeof Shown>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `hash` is the address the story opens at; the component reads it as the app does. */
const open = (at: string, snapshot: Snapshot = exampleOn, more: Partial<Parameters<typeof Shown>[0]> = {}): Story =>
  ({ args: { snapshot, at, ...more }, parameters: { world: { replies, hash: at ? `#/wallet/private/${at}` : "#/wallet/private" } } });
const phone = (story: Story): Story => ({ ...story, globals: { viewport: { value: "phone", isRotated: false } } });
const PAY = `pay/${EXAMPLE_PERSON}`;
const button = async (canvas: ReturnType<typeof within>, name: string | RegExp) => canvas.findByRole("button", { name });

export const Default: Story = open("");
export const Off: Story = open("", exampleSnapshots.off);
export const Loading: Story = open("", exampleSnapshots.loading);
export const Unreachable: Story = open("", exampleSnapshots.unreachable);
export const Unread: Story = open("", exampleSnapshots.unread);
export const NothingYet: Story = open("", exampleSnapshots.empty, { who: peopleLive(emptyPeople) });
export const WaitingMoney: Story = open("", exampleSnapshots.waiting);
export const NetworkNotAnswering: Story = open("", { ...exampleOn, error: { code: "LEDGER_UNREADABLE" } });
/** The ring breaks behind every word that stands around the orb, however long. */
const brokenRing: NonNullable<Story["play"]> = async ({ canvasElement }) => {
  const words = () => [...canvasElement.querySelectorAll<HTMLElement>(".pv-place :is(b, small)")];
  await waitFor(() => expect(words().length).toBeGreaterThan(2));
  for (const word of words()) await expect(getComputedStyle(word).backgroundColor).toBe("rgb(0, 0, 0)");
};
export const LargeAmountsAndLongNames: Story = { ...open("", {
  ...exampleOn, balances: exampleOn.balances.map((b) => ({ ...b, available: 123_456_789_012_345_678n })),
}, { who: peopleLive({ ...somePeople, contacts: [contactOf(uuid("e"), "long", LONG_NAME), leo] }) }), play: brokenRing };

export const Words: Story = open("turn-on", exampleSnapshots.off);
export const CheckWords: Story = {
  ...open("turn-on", exampleSnapshots.off),
  play: async ({ canvas }) => { await userEvent.click(await button(canvas, "I've written them")); },
};
export const TurnsOn: Story = {
  ...open("turn-on", exampleSnapshots.off),
  name: "Turns on once the three words are right",
  play: async ({ canvas }) => {
    await userEvent.click(await button(canvas, "I've written them"));
    const confirm = await button(canvas, "Turn on with passkey");
    await expect(confirm).toBeDisabled();
    for (const group of canvas.getAllByRole("group", { name: /^Word \d+$/ })) {
      const place = Number(group.getAttribute("aria-label")!.slice(5)) - 1;
      await userEvent.click(within(group).getByRole("button", { name: MADE_UP_WORDS[place]! }));
    }
    await userEvent.dblClick(confirm);
    await canvas.findByRole("heading", { name: "Private money is on" });
    await expect(calls).toEqual(["keep", "publish"]);
  },
};
export const PasskeyCancelledOnTurnOn: Story = {
  ...open("turn-on", { ...exampleOn, receivingKey: "NOT_PUBLISHED" }, { behave: { cancel: true } }),
  play: async ({ canvas }) => {
    await userEvent.click(await button(canvas, "Turn on with passkey"));
    await canvas.findByRole("heading", { name: "Not signed" });
    await expect(await button(canvas, "Turn on with passkey")).toBeEnabled();
  },
};
export const Restore: Story = open("restore", exampleSnapshots.off);
export const RestoreWrongWord: Story = {
  ...open("restore", exampleSnapshots.off, { behave: { restore: { code: "RECOVERY_UNKNOWN_WORD", place: 5 } } }),
  play: async ({ canvas }) => {
    const first = await canvas.findByRole("textbox", { name: "Word 1" });
    await userEvent.click(first);
    await userEvent.paste(MADE_UP_WORDS.join(" "));
    await userEvent.click(await button(canvas, "Restore"));
    await canvas.findByRole("heading", { name: "Check word 5" });
    await expect(canvas.getByRole("textbox", { name: "Word 5" })).toHaveFocus();
  },
};
export const Restored: Story = {
  ...open("restore", exampleSnapshots.off),
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("textbox", { name: "Word 1" }));
    await userEvent.paste(MADE_UP_WORDS.join(" "));
    await userEvent.click(await button(canvas, "Restore"));
    await canvas.findByRole("heading", { name: "Found your money" });
  },
};
export const ShowWordsAgain: Story = {
  ...open("words"),
  play: async ({ canvas }) => {
    await userEvent.click(await button(canvas, "Show the words"));
    await waitFor(() => expect(canvas.getByRole("list", { name: "Your 12 words" })).toHaveTextContent(MADE_UP_WORDS[11]!));
  },
};
export const Forget: Story = open("forget");

export const PutIn: Story = {
  ...open("put-in/500000000"),
};
export const PutInOnePressTwice: Story = {
  ...open("put-in/500000000"),
  name: "A double press puts in once",
  play: async ({ canvas }) => {
    await userEvent.dblClick(await button(canvas, "Put in with passkey"));
    await canvas.findByRole("heading", { name: "On the way" });
    await expect(calls).toEqual(["putIn", "sign"]);
  },
};
export const PutInPasskeyCancelled: Story = {
  ...open("put-in/500000000", exampleOn, { behave: { cancel: true } }),
  play: async ({ canvas }) => {
    await userEvent.click(await button(canvas, "Put in with passkey"));
    await canvas.findByText(/Nothing was sent/);
    await expect(await button(canvas, "Put in with passkey")).toBeEnabled();
  },
};
export const PutInOnTheWay: Story = open("put-in", exampleWith("putIn", "CONFIRMING"));
export const PutInDone: Story = open("put-in", exampleWith("putIn", "DONE"));
export const PutInPaused: Story = open("put-in", { ...exampleOn, config: { ...exampleOn.config!, payInOn: false } });
export const PutInAboveTheLimit: Story = open("put-in/90000000000");

export const TakeOut: Story = {
  ...open("take-out"),
  play: async ({ canvas }) => { await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "40"); },
};
export const TakenOut: Story = open("take-out", exampleWith("takeOut", "DONE"));

export const ChooseWhoToPay: Story = open("pay");
export const Pay: Story = {
  ...open(PAY),
  play: async ({ canvas }) => { await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "25"); },
};
export const PayConfirm: Story = {
  ...open(PAY),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "25");
    await userEvent.click(await button(canvas, "Next"));
  },
};
export const PayWhoCanSee: Story = {
  ...open(PAY),
  play: async ({ canvas }) => { await userEvent.click(await button(canvas, /Outsiders don't see/)); },
};
export const PayStarts: Story = {
  ...open(PAY),
  name: "Pays once however often it is pressed",
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "25");
    await userEvent.click(await button(canvas, "Next"));
    await userEvent.dblClick(await button(canvas, "Pay privately"));
    await canvas.findByRole("heading", { name: "Keep this open" });
    await expect(calls).toEqual(["pay"]);
  },
};
export const NotEnough: Story = {
  ...open(PAY),
  play: async ({ canvas }) => { await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "300"); },
};
export const WaitingForEarlierMoney: Story = {
  ...open(PAY, exampleSnapshots.waiting),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "30");
    await canvas.findByText("Some of it is still on its way.");
  },
};
export const MakingTheProof: Story = open(PAY, exampleWith("pay", "PROVING"));
export const Sending: Story = open(PAY, exampleWith("pay", "SENDING"));
export const Sent: Story = open(PAY, exampleWith("pay", "DONE"));
export const NotConfirmedAfterReload: Story = {
  ...open("pay", exampleWith("pay", "UNANSWERED")),
  name: "After a reload, a payment on its way is shown and not paid again",
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "Sent, not confirmed yet" });
    await expect(canvas.queryByRole("button", { name: "Pay privately" })).toBeNull();
    await userEvent.click(await button(canvas, "Check again"));
    await expect(calls).toEqual(["tick"]);
  },
};
export const ProofFailed: Story = open(PAY, exampleWith("pay", "FAILED", "PROVER_FAILED"));
export const TheirKeyChanged: Story = open(PAY, exampleWith("pay", "FAILED", "CONTACT_KEY_CHANGED"));
export const NotTurnedOn: Story = { args: { at: PAY }, parameters: { world: { replies: notOn, hash: `#/wallet/private/${PAY}` } } };

export const History: Story = open("history");
export const NoHistory: Story = open("history", exampleSnapshots.empty);
export const Received: Story = open("received/2", { ...exampleOn, history: [{ id: "note:2", type: "RECEIVED", asset: 1, amount: 250_000_000n, at: null, personId: EXAMPLE_PERSON }] });

export const Phone: Story = phone(open(""));
export const PhonePay: Story = phone(open(PAY));
export const PhoneWords: Story = phone(open("turn-on", exampleSnapshots.off));


export const LongNamesOnPhone: Story = { ...phone(LargeAmountsAndLongNames), play: brokenRing };
