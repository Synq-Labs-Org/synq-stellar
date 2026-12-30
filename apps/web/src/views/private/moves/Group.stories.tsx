import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { view, page } from "../../../../.storybook/frames.tsx";
import { LONG_GROUP } from "../../../../.storybook/example.ts";
import { exampleLeave, exampleOn, examplePrivate } from "../../../lib/private/examples.ts";
import type { Snapshot } from "../../../lib/private/types.ts";
import { PrivateContext } from "../context.ts";
import { pinned } from "../../group/money-tab/story-data/world.tsx";
import { rememberGroups } from "../../../lib/group-look.ts";
import { acting, GROUP, groupReplies, hashOf, MINE, Shown, type Behaviour, type GroupOver } from "./Group.story-kit.tsx";
import { Group } from "./Group.tsx";
import { GroupAdd } from "./GroupAdd.tsx";
import { GroupChoose } from "./GroupChoose.tsx";
import { GroupJoining } from "./GroupJoining.tsx";
import { Groups } from "./GroupOrbit.tsx";
import { GroupOut } from "./GroupOut.tsx";
import { GroupPart } from "./GroupPart.tsx";
import { GroupJoinPrivately, GroupRoute, GroupRouteOnSheet } from "./GroupRoute.tsx";

const calls: string[] = [];
function Under({ hidden }: { hidden: boolean }) {
  rememberGroups([{ id: GROUP, holds: "XLM_ONLY" }]);
  return <PrivateContext.Provider value={examplePrivate(exampleOn)}><GroupJoinPrivately groupId={GROUP} member={hidden ? MINE : "C".padEnd(56, "A")} /></PrivateContext.Provider>;
}
const ADD = `group/${GROUP}/add`;
const OUT = `group/${GROUP}/out`;
const HOME = `group/${GROUP}`;

const meta = {
  title: "Wallet and payments/Private money/Groups",
  component: Shown,
  subcomponents: { Group, GroupAdd, GroupJoining, GroupPart, GroupOut, GroupChoose, Groups, GroupRoute, GroupRouteOnSheet, GroupJoinPrivately, PrivateContext },
  parameters: { ...view({}, 900), docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "Adding to an XLM group from private money, the part held there, and bringing it back. Everything here is made up." } } },
  decorators: [page("wallet")],
  beforeEach: () => { calls.length = 0; return pinned(); },
} satisfies Meta<typeof Shown>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (at: string, over: GroupOver = {}, snapshot: Snapshot = exampleOn, behave: Behaviour = {}): Story => ({
  args: { at, snapshot, behave: { calls, ...behave } }, parameters: { world: { replies: groupReplies(over), hash: hashOf(at) } },
});
const phone = (story: Story): Story => ({ ...story, globals: { viewport: { value: "phone", isRotated: false } } });
const heading = (name: string | RegExp): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name })).toBeVisible(); };

/** Twice pressed is once asked. */
export const Privately: Story = {
  ...open(ADD),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "50");
    await expect(canvas.getByText("Anyone sees your group address add 50 XLM.")).toBeVisible();
    await userEvent.dblClick(canvas.getByRole("button", { name: "Add privately" }));
    await waitFor(() => expect(calls.filter((c) => c === "groupIn")).toHaveLength(1));
  },
};
export const FirstTime: Story = { ...open(ADD, { hidden: false, part: "0" }), play: heading(`Add to Lisbon trip fund`) };
export const HoldsAShareUnderTheAccount: Story = {
  ...open(ADD, { hidden: false }),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Take your share out first" })).toBeVisible(); },
};
export const OtherCoinsToo: Story = {
  ...open(ADD, { mode: "MIXED", hidden: false, part: "0" }),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: /Only for groups that hold XLM alone/ })).toBeDisabled(); },
};
export const WhoSeesIt: Story = {
  ...open(ADD),
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /your group address/ }));
    await expect(await canvas.findByText("That it's you.")).toBeVisible();
  },
};
export const NotEnough: Story = {
  ...open(ADD),
  play: async ({ canvas }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Amount in XLM" }), "300");
    await expect(canvas.getByRole("button", { name: "Put 180 XLM in" })).toBeVisible();
  },
};
export const ConfirmAndReplaceRules: Story = {
  ...open(ADD, {}, acting("groupIn", "NEEDS_MEMBER_PASSKEY", { replacesRules: true })),
  play: async ({ canvas }) => { await expect(await canvas.findByText(/you can't pause, stop the agent, propose or add money/)).toBeVisible(); },
};
export const PasskeyPromptClosed: Story = {
  ...open(ADD, {}, acting("groupIn", "NEEDS_MEMBER_PASSKEY"), { cancel: true }),
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Confirm with passkey" }));
    await expect(await canvas.findByText(/The passkey prompt was closed/)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Confirm with passkey" })).toBeEnabled();
  },
};
export const WaitingForTheFirstRules: Story = {
  ...open(ADD, { rules: false }, acting("groupIn", "WAITING_FOR_RULES")),
  play: async ({ canvas }) => { await expect(await canvas.findByText(/first rules will name it/)).toBeVisible(); },
};
export const WaitingBeforeTheGroupIsSetUp: Story = {
  ...open(ADD, { setUp: false }, acting("groupIn", "WAITING_FOR_RULES")),
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/first rules will name it/)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Go to the group" })).toBeVisible();
  },
};
export const WaitingForNewRules: Story = {
  ...open(ADD, { hidden: true, rules: false, proposal: false }, acting("groupIn", "WAITING_FOR_RULES", { replacesRules: true })),
  play: heading("Joining"),
};
export const AskForNewRules: Story = {
  ...open(ADD, {}, acting("groupIn", "WAITING_FOR_RULES", { address: "G".padEnd(56, "B") })),
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Ask in the group chat" }));
    await expect(location.hash).toBe(`#/g/${GROUP}/chat`);
  },
};
export const ApproveTheRules: Story = {
  ...open(ADD, { proposal: true }, acting("groupIn", "NEEDS_RULES_APPROVAL")),
  play: async ({ canvas }) => {
    const approve = await canvas.findByRole("button", { name: "Approve these rules" });
    await waitFor(() => expect(approve).toBeEnabled());
  },
};
export const WaitingForApprovals: Story = {
  ...open(ADD, { proposal: true }, acting("groupIn", "WAITING_FOR_APPROVALS", { address: "G".padEnd(56, "B") })),
  play: async ({ canvas }) => { await expect(await canvas.findByText("1 of 2")).toBeVisible(); },
};
export const WaitingToBeStarted: Story = {
  ...open(ADD, {}, acting("groupIn", "WAITING_FOR_ACTIVATION", { address: "G".padEnd(56, "B") })),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Go to Decisions" })).toBeVisible(); },
};
/** The page opened again in the middle: it shows where it is. */
export const OpenedAgainWhileAdding: Story = { ...open(HOME, {}, acting("groupIn", "DEPOSITING")), play: heading("Joining") };
export const NetworkNotAnswering: Story = { ...open(ADD, {}, acting("groupIn", "FUNDING", { error: { code: "LEDGER_UNREADABLE" } })), play: heading("Joining") };
export const Added: Story = { ...open(ADD, {}, acting("groupIn", "DONE")), play: heading("Added") };
export const AddressStaysPut: Story = { ...open(ADD, {}, acting("groupIn", "FAILED", { error: { code: "GROUP_ADDRESS_FIXED" } })), play: heading(/can't change yet/) };
export const ProofFailed: Story = { ...open(ADD, {}, acting("groupIn", "FAILED", { error: { code: "PROVER_FAILED" } })), play: heading("The proof didn't finish") };

export const YourPart: Story = { ...open(HOME), play: heading("Your part") };
export const TakeItOut: Story = {
  ...open(OUT),
  play: async ({ canvas }) => {
    await userEvent.dblClick(await canvas.findByRole("button", { name: "Take out 50 XLM" }));
    await waitFor(() => expect(calls.filter((c) => c === "groupOut")).toHaveLength(1));
  },
};
export const TakingItOut: Story = { ...open(OUT, {}, acting("groupOut", "LEAVING")), play: heading("Taking out") };
export const Back: Story = { ...open(OUT, {}, acting("groupOut", "DONE")), play: heading("Back in private") };
/** Nothing is chosen for the person, and the button says what it gives up. */
export const APoolCannotPay: Story = {
  ...open(OUT, {}, acting("groupOut", "NEEDS_LEAVE_DECISION", { leave: exampleLeave.stuckPool })),
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("button", { name: "Choose one" })).toBeDisabled();
    for (const radio of canvas.getAllByRole("radio")) await expect(radio).not.toBeChecked();
    await userEvent.click(canvas.getByRole("radio", { name: /Leave now without/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Leave now, give up 10 XLM" }));
    await waitFor(() => expect(calls).toContain("choose NOW_GIVING_UP"));
  },
};
export const AmountsUnknown: Story = {
  ...open(OUT, {}, acting("groupOut", "NEEDS_LEAVE_DECISION", { leave: { ...exampleLeave.stuckPool, giveUp: { pools: ["C".padEnd(56, "A")], receive: null, lose: null } } })),
  play: async ({ canvas }) => { await expect(await canvas.findByText(/how much can't be read/)).toBeVisible(); },
};
export const AlreadyQueued: Story = { ...open(OUT, {}, acting("groupOut", "NEEDS_LEAVE_DECISION", { leave: exampleLeave.queued })), play: heading("A withdrawal is already queued") };
export const WaitingInTheQueue: Story = { ...open(OUT, {}, acting("groupOut", "WAITING_IN_QUEUE", { leave: exampleLeave.queued })), play: heading("Waiting in the queue") };
export const CouldNotTakeOut: Story = { ...open(OUT, {}, acting("groupOut", "FAILED", { error: { code: "GROUP_CANNOT_PAY_NOW" } })), play: heading("The group can't pay just now") };

export const LongNameAndLargeAmount: Story = { ...open(HOME, { name: LONG_GROUP, part: "9223372036854775807" }), play: heading("Your part") };
export const OnTheOrbit: Story = {
  ...open("", {}, acting("groupIn", "WAITING_FOR_APPROVALS")),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("link", { name: /Lisbon trip fund: needs you|Lisbon trip fund: joining/ })).toBeVisible(); },
};
export const SeveralGroups: Story = { ...open("groups", {}, acting("groupIn", "WAITING_FOR_APPROVALS")), play: heading("Your private parts") };
export const PrivatelyOnPhone = phone(open(ADD));
export const YourPartOnPhone = phone(open(HOME));
export const ChooseOnPhone = phone(open(OUT, {}, acting("groupOut", "NEEDS_LEAVE_DECISION", { leave: exampleLeave.stuckPool })));

/** Under getting started: the way in before joining, and the part held in its place once joined. */
const under = (hidden: boolean, part: string): Story => ({
  ...open("", { hidden, part }),
  render: () => <Under hidden={hidden} />,
});
export const JoinPrivatelyBeforeRules: Story = {
  ...under(false, "0"),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("link", { name: "Join privately" })).toBeVisible(); },
};
export const JoinedPrivatelyBeforeRules: Story = {
  ...under(true, "50000000"),
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("link", { name: "Your private part: 5 XLM" })).toBeVisible();
    await expect(canvas.queryByRole("link", { name: "Join privately" })).toBeNull();
  },
};
