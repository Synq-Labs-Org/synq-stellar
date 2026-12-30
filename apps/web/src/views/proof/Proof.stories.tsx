import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PaymentProof } from "@sync-stellar/private-wallet/proof";
import { expect, screen } from "storybook/test";
import { exampleOn, examplePrivate } from "../../lib/private/examples.ts";
import { PrivateContext } from "../private/context.ts";
import { ExportSheet, ExportView } from "./ExportSheet.tsx";
import { CheckView, ProofCheck } from "./ProofCheck.tsx";
import { ProofMakeView, ProofSheet } from "./ProofSheet.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import "../split/split.css";

const nothing = () => {};
const make = (stage: Parameters<typeof ProofMakeView>[0]["stage"]) => (
  <Sheet title="Make a proof" onClose={nothing}>
    <ProofMakeView stage={stage} amount="25 XLM" other="Ben" when="30 Dec, 14:12" madeBy="PAYER" reader="Sam" copied={false}
      onReader={nothing} onMake={nothing} onCopy={nothing} onSave={nothing} />
  </Sheet>
);
const proof = {
  format: "sync-payment-proof/1", network: "Test SDF Network ; September 2015", pool: `C${"A".repeat(55)}`, position: 138, asset: 1, amount: "250000000",
  owner: "1".repeat(64), rho: "2".repeat(64), said: { reader: "Sam", madeBy: "PAYER", other: "Ben", at: "2026-12-30T08:42:00.000Z", txHash: "a".repeat(64) },
} as PaymentProof;
const exported = (stage: Parameters<typeof ExportView>[0]["stage"], count = 3) => (
  <Sheet title="Export history" onClose={nothing}>
    <ExportView from="" to="" count={count} undated={count ? 1 : 0} format="csv" stage={stage} file="sync-history-2026-12-30.csv"
      onFrom={nothing} onTo={nothing} onFormat={nothing} onMake={nothing} onDone={nothing} />
  </Sheet>
);
const check = (stage: Parameters<typeof CheckView>[0]["stage"]) => <CheckView stage={stage} onOpen={nothing} onAgain={nothing} onClear={nothing} />;

const meta = {
  title: "Private money/Proof",
  component: CheckView,
  subcomponents: { ProofCheck, ProofMakeView, ProofSheet, ExportView, ExportSheet },
  args: { stage: { at: "paste" }, onOpen: nothing, onAgain: nothing, onClear: nothing },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof CheckView>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Paste: Story = {};
export const NotAProof: Story = { args: { stage: { at: "paste", problem: "That isn't a payment proof." } } };
export const Checking: Story = { args: { stage: { at: "checking" } } };
export const Real: Story = {
  args: { stage: { at: "found", proof } },
  play: async () => { await expect(screen.getByText(/doesn't show who paid/)).toBeVisible(); },
};
export const NotOnTheNetwork: Story = { args: { stage: { at: "not-found" } } };
export const AnotherPool: Story = { render: () => check({ at: "other-pool" }) };
export const SwitchedOff: Story = { args: { stage: { at: "off" } } };
export const Offline: Story = { args: { stage: { at: "offline" } } };
export const Page: Story = { render: () => <ProofCheck /> };

export const WhatTheyLearn: Story = { render: () => make({ at: "ask" }) };
export const Making: Story = { render: () => make({ at: "making" }) };
export const NotMade: Story = { render: () => make({ at: "failed", why: "The network didn't answer. No proof was made." }) };
export const Ready: Story = { render: () => make({ at: "ready", code: "syncproof1.example", link: "http://localhost/#/proof/syncproof1.example" }) };
export const MakePanel: Story = {
  render: () => <PrivateContext.Provider value={examplePrivate(exampleOn)}><ProofSheet entryId="1" other="Ben" onClose={nothing} /></PrivateContext.Provider>,
};

export const Export: Story = { render: () => exported("ready") };
export const ExportNothing: Story = { render: () => exported("ready", 0) };
export const Exporting: Story = { render: () => exported("making") };
export const ExportFailed: Story = { render: () => exported("failed") };
export const Exported: Story = { render: () => exported("saved") };
export const ExportPanel: Story = {
  render: () => <PrivateContext.Provider value={examplePrivate(exampleOn)}><ExportSheet nameOf={() => "Ben"} onClose={nothing} /></PrivateContext.Provider>,
};
