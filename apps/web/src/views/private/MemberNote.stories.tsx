import type { Meta, StoryObj } from "@storybook/react-vite";
import { useMemo, useState } from "react";
import { expect, screen, userEvent, waitFor } from "storybook/test";
import { view } from "../../../.storybook/frames.tsx";
import { ApiFailure } from "../../lib/api.ts";
import type { PrivateClient } from "../../lib/private/client.ts";
import { PrivateFailure } from "../../lib/private/errors.ts";
import { exampleAction, exampleOn, exampleSnapshots, examplePrivate } from "../../lib/private/examples.ts";
import type { Snapshot, Step } from "../../lib/private/types.ts";
import { ApprovalSheet } from "../asset-groups/ApprovalSheet.tsx";
import * as made from "../group/money-tab/story-data/world.tsx";
import { StopSheet } from "../group/decisions-tab/StopSheet.tsx";
import { PrivateContext } from "./context.ts";
import { MemberNote } from "./MemberNote.tsx";

const calls: string[] = [];
const SLOT = `groupCall:${made.signed.group}`;
const OPERATION = "66666666-6666-4666-8666-000000000001";
type As = "ready" | "off" | "words";

/** The group's own signing sheet for a member whose passkey the server refuses, over a made-up wallet. */
function Sheet({ as = "ready", ends = "CONFIRMING" }: { as?: As; ends?: Step }) {
  const [snapshot, setSnapshot] = useState<Snapshot>(as === "off" ? exampleSnapshots.off : exampleOn);
  const client = useMemo(() => ({
    async prepareGroupCall() {
      calls.push("prepare");
      if (as === "words") throw new PrivateFailure("WRONG_WORDS");
      return {
        exact: [["Signed by", made.signed.member]] as [string, string][],
        call: {
          operationId: OPERATION, kind: "PAUSE", groupId: made.signed.group, networkId: "0".repeat(64), summary: "Pause the group",
          invocation: { contract: made.signed.contracts[0]!.address, function: "pause", args: [], subInvocations: [] },
          expiresAt: new Date(made.signed.now + 600_000).toISOString(), consent: { deadline: null },
        },
      };
    },
    async sendGroupCall() {
      calls.push("send");
      setSnapshot((now) => ({ ...now, actions: { [SLOT]: { ...exampleAction("groupCall", ends), id: OPERATION } } }));
    },
  }) as unknown as PrivateClient, []);
  return (
    <PrivateContext.Provider value={{ ...examplePrivate(snapshot), client }}>
      <ApprovalSheet title="Pause the group" heading="Pause the group?" intent={{ kind: "PAUSE" }} where={made.where({ mode: "XLM_ONLY" })}
        facts={[["What happens", "Nothing new goes in or out to pools."]]} onClose={() => {}} privately={{ action: "pause" }}
        prepare={async () => { throw new ApiFailure("REQUEST_INVALID", 400, null, "PrivateMember"); }} />
    </PrivateContext.Provider>
  );
}

const meta = {
  title: "Groups/Signing with a private address",
  component: Sheet,
  subcomponents: { MemberNote, StopSheet, ApprovalSheet },
  parameters: { ...view({ ...made.world() }, 900) },
  beforeEach: () => { calls.length = 0; return made.pinned(); },
} satisfies Meta<typeof Sheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedHereAndConfirmed: Story = {
  args: { ends: "DONE" },
  play: async () => {
    const sign = await screen.findByRole("button", { name: "Sign with private address" });
    await waitFor(() => expect(sign).toBeEnabled());
    await userEvent.dblClick(sign);
    await expect(await screen.findByRole("heading", { name: "Confirmed" })).toBeVisible();
    await expect(calls).toEqual(["prepare", "send"]);
  },
};
export const Confirming: Story = {
  play: async () => {
    const sign = await screen.findByRole("button", { name: "Sign with private address" });
    await waitFor(() => expect(sign).toBeEnabled());
    await userEvent.click(sign);
    await expect(await screen.findByRole("heading", { name: "Confirming" })).toBeVisible();
  },
};
export const PrivateMoneyNotOnHere: Story = {
  args: { as: "off" },
  play: async () => {
    await expect(await screen.findByRole("link", { name: "Restore from my words" })).toHaveAttribute("href", "#/wallet/private/restore");
    await expect(screen.queryByRole("button", { name: /Sign with|Approve with/ })).toBeNull();
  },
};
export const OtherWords: Story = {
  args: { as: "words" },
  play: async () => { await expect(await screen.findByText(/don't hold your address/)).toBeVisible(); },
};
export const OnPhone: Story = { ...PrivateMoneyNotOnHere, globals: { viewport: { value: "phone", isRotated: false } } };
