import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { view as world } from "../../../.storybook/frames.tsx";
import { refused } from "../../../.storybook/example.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { holdSigned, noteClosedUnsigned, track } from "../../lib/operations.ts";
import { BYTES, group, GROUP, NOW, pausing, pin } from "../group/decisions-tab/story-data.ts";
import { Approval, ClosedUnsigned, SendsOnce, SignedHere } from "./Approval.tsx";
import { ApprovalSheet } from "./ApprovalSheet.tsx";

const meta = {
  title: "Decisions/Approval",
  component: Approval,
  subcomponents: { ApprovalSheet, SignedHere, SendsOnce, ClosedUnsigned },
  args: {
    title: "Pause the group", intent: { kind: "PAUSE" }, where: { groupId: GROUP, group: group(), member: BYTES.me },
    facts: [["What happens", "Nothing new is added or risked. Members can still leave."]],
    prepare: (key) => assetApi("assetPause", { params: { id: GROUP }, body: {}, key }), onClose: fn(),
  },
  beforeEach: pin,
  parameters: {
    ...world({ replies: pausing(), now: NOW }),
    docs: { description: { component: "The plain view of an approval, on the page. `ApprovalSheet` is the same approval in the side sheet, with the same checks." } },
  },
} satisfies Meta<typeof Approval>;

export default meta;
type Story = StoryObj<typeof meta>;

const approve: NonNullable<Story["play"]> = async ({ userEvent }) => {
  const button = () => within(document.body).getByRole("button", { name: "Approve with passkey" });
  await waitFor(() => expect(button()).toBeEnabled());
  await userEvent.click(button());
};

export const Asking: Story = {};
export const Signed: Story = { play: approve };
export const Refused: Story = { parameters: { world: { replies: [refused(/./, "REQUEST_INVALID", 400)] } } };
export const Offline: Story = { parameters: { world: { offline: true } } };
export const InTheSheet: Story = { render: (args) => <ApprovalSheet {...args} heading="Pause the group?" /> };
export const InTheSheetConfirmed: Story = {
  render: (args) => <ApprovalSheet {...args} heading="Pause the group?" />,
  play: async (context) => {
    await approve(context);
    await expect(await within(document.body).findByRole("button", { name: "Done" })).toBeVisible();
  },
};
export const SignedInThisTab: Story = {
  beforeEach: () => {
    pin();
    track({ operationId: "99999999-9999-4999-8999-999999999999", groupId: GROUP, executionId: null, transaction: null, kind: "PAUSE", subject: "Pause the group", at: new Date(NOW).toISOString() });
  },
  render: () => <SignedHere groupId={GROUP} />,
};
/** Signed and sent with no answer: the same request can be asked again. */
export const SignedAndUnanswered: Story = {
  beforeEach: () => {
    pin();
    const operationId = "88888888-8888-4888-8888-888888888888";
    holdSigned(operationId, { body: {} as never, key: "story", expiresAt: new Date(Date.now() + 120_000).toISOString() });
    track({ operationId, groupId: GROUP, executionId: null, transaction: null, kind: "PAUSE", subject: "Pause the group", at: new Date(NOW).toISOString() });
  },
  render: () => <SignedHere groupId={GROUP} />,
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Ask for the result of this same request" })).toBeVisible(); },
};
/** The request ran out while its answer was still missing: asking sends nothing. */
export const AskingAfterItRanOut: Story = {
  render: () => <SendsOnce expiresAt="2020-01-01T00:00:00.000Z" />,
  play: async ({ canvas }) => { await expect(await canvas.findByText(/nothing is sent any more: asking only reads/)).toBeVisible(); },
};
/** The review was closed with the passkey prompt still up. */
export const ClosedDuringThePasskey: Story = {
  beforeEach: () => { noteClosedUnsigned(true); return () => noteClosedUnsigned(false); },
  render: () => <ClosedUnsigned />,
  play: async ({ canvas }) => { await expect(await canvas.findByText(/nothing was sent/)).toBeVisible(); },
};
