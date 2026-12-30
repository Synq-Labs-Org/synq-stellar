import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";
import { ADA, LONG_NAME, NAMES, never, ok, refused, SIXTEEN } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import type { World } from "../../../.storybook/world.ts";
import { ApiFailure } from "../../lib/api.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import type { Flow, FlowState } from "./flow.ts";
import { GoalCard, GoalCardView } from "./GoalCard.tsx";
import { GoalPage, GoalView } from "./GoalPage.tsx";
import { GoalRow, GoalsSection } from "./GoalsSection.tsx";
import { GoalsStayYours, HeldGoals } from "./HeldGoals.tsx";
import { NewGoal } from "./NewGoal.tsx";
import { Amount, GoalOrbit, Lines, Ring } from "./parts.tsx";
import { Question } from "./Question.tsx";
import { CancelSheet, GiveSheet, Sign, TakeBackSheet } from "./sheets.tsx";
import * as made from "./story-data.ts";

const names = (id: string) => (id === ADA ? "You" : NAMES.get(id) ?? "Member");
const members = [...NAMES].map(([userId, displayName], i) => ({ userId, displayName, role: i ? "MEMBER" as const : "CREATOR" as const, smartAccount: made.goal().terms.members[i]! }));
const base = { names, me: ADA, asset: null, now: made.NOW, onChanged: () => {} };
const world = (replies: World["replies"] = []): World => ({ replies, now: made.NOW });

const meta = {
  title: "Groups/Goals",
  component: GoalView,
  subcomponents: { HeldGoals, GoalsStayYours, GoalPage, GoalCard, GoalCardView, GoalRow, GoalsSection, NewGoal, GiveSheet, TakeBackSheet, CancelSheet, Sign, Question, GoalOrbit, Ring, Amount, Lines },
  args: { ...base, goal: made.goal() },
  parameters: { ...view(world(), 900), docs: { description: { component: "Money friends collect towards a target by a date: paid to the agreed address when full, sent back to each when it is not." } } },
} satisfies Meta<typeof GoalView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Collecting: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Give" })).toBeEnabled();
    await expect(canvas.getByRole("button", { name: "Cancel the vault" })).toBeVisible();
  },
};
export const NotTheCreator: Story = {
  args: { me: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb" },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("button", { name: "Cancel the vault" })).toBeNull(); },
};
export const Empty: Story = { args: { goal: made.goal({ gave: [0, 0, 0, 0] }) } };
export const Reached: Story = {
  args: { goal: made.full() },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("button", { name: "Take back" })).toBeNull(); },
};
export const PaymentCannotArrive: Story = { args: { goal: made.payFailed() } };
export const Paid: Story = { args: { goal: made.paid() } };
export const MissedSendingBack: Story = {
  args: { goal: made.sending() },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Take yours back now" })).toBeEnabled(); },
};
export const MissedAllSentBack: Story = { args: { goal: made.allBack() } };
export const YoursDidNotArrive: Story = { args: { goal: made.held() } };
export const Cancelled: Story = { args: { goal: made.goal({ extra: { state: "CANCELLED" } }) } };
export const LastSeenOnly: Story = { args: { goal: made.goal({ extra: { current: false } }) } };
export const LongNames: Story = { args: { goal: made.goal({ extra: { title: "The long weekend in the mountains with everyone from the old flat and two more", payeeId: ADA } }), names: () => LONG_NAME } };
export const SixteenPeople: Story = {
  args: { goal: made.goal({ extra: {
    members: SIXTEEN.map((m, i) => ({ personId: m.userId, address: `C${"ABCDEFGHJKLMNPQR"[i]!.repeat(55)}` })),
  } }) },
};

export const AskedToPayFromTheVault: Story = {
  args: { goal: made.question() },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Say yes" })).toBeEnabled();
    await expect(canvas.getByRole("button", { name: "Not me" })).toBeEnabled();
  },
};
export const SaidYes: Story = {
  args: { goal: made.question([60, 90, 0, 0]) },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Take back my yes" })).toBeEnabled(); },
};
export const QuestionPaid: Story = { args: { goal: made.question([120, 90, 90, 0], { state: "PAID" }) } };
const passed = made.goal({ deadlineDays: -1, target: 300 }).terms;
export const QuestionPaying: Story = { args: { goal: made.question([120, 90, 90, 0]) } };
export const QuestionPayeeClosed: Story = { args: { goal: made.question([0, 0, 0, 0], { payeeClosed: true }) } };
export const PayeeClosed: Story = { args: { goal: made.goal({ extra: { payeeClosed: true } }) } };
export const QuestionCannotBePaid: Story = { args: { goal: made.question([120, 90, 90, 0], { blocked: { payee: true, members: [] } }) } };
export const QuestionNotCoveredSending: Story = { args: { goal: made.question([60, 90, 0, 0], { terms: passed }) } };
export const QuestionNotCovered: Story = { args: { goal: made.question([0, 0, 0, 0], { terms: passed, returned: made.question([60, 90, 0, 0]).givers }) } };
export const QuestionHeld: Story = { args: { goal: made.question([60, 0, 0, 0], { terms: passed, blocked: { payee: false, members: [made.goal().terms.members[0]!] } }) } };

export const InTheChat: Story = {
  render: () => <ul>{[made.goal(), made.full(), made.paid(), made.allBack(), made.question()].map((g, i) => <li key={i} className="goal-card-line"><GoalCardView goal={g} names={names} me={ADA} now={made.NOW} /></li>)}</ul>,
};

export const ReadingOneGoal: Story = { parameters: { world: world([never(/\/v1\/goals\//)]) }, render: () => <GoalPage goalId={made.goal().id} me={ADA} /> };
export const OneGoalCannotBeRead: Story = { parameters: { world: world([refused(/\/v1\//, "RESOURCE_NOT_FOUND", 404)]) }, render: () => <GoalPage goalId={made.goal().id} me={ADA} /> };
export const AfterLeavingTheGroup: Story = { parameters: { world: world([ok(/\/v1\/goals\/[^/]+$/, made.goal()), refused(/\/v1\/groups\//, "GROUP_NOT_FOUND", 403)]) }, render: () => <GoalPage goalId={made.goal().id} me={ADA} /> };
export const ChatLineBeforeTheGoalIsKnown: Story = {
  parameters: { world: world([ok(/\/goals$/, { goals: [], creating: false })]) },
  render: () => (
    <ul><GoalCard groupId={made.goal().groupId} names={names} me={ADA} fallback={<li className="system"><span>A goal was started</span></li>}
      event={{ seq: "1", id: "1", kind: "TX_STATE", payload: {}, occurredAt: "2026-12-30T12:00:00Z" } as never} /></ul>
  ),
};

const section = { groupId: made.goal().groupId, members, me: ADA, names, people: undefined, vaultMode: "USDC_ONLY" as const };
export const OnTheMoneyPage: Story = {
  parameters: { world: world([ok(/\/goals$/, { goals: [made.goal(), { ...made.paid(), id: "ef".repeat(32), title: "Rent" }], creating: false })]) },
  render: () => <GoalsSection {...section} />,
  play: async ({ canvas }) => { await expect(await canvas.findByText("Cabin in March")).toBeVisible(); },
};
export const NoGoalsYet: Story = { parameters: { world: world([ok(/\/goals$/, { goals: [], creating: false })]) }, render: () => <GoalsSection {...section} vaultMode={null} /> };
export const GoalsCannotBeRead: Story = { parameters: { world: world([refused(/\/goals$/, "READ_UNAVAILABLE")]) }, render: () => <GoalsSection {...section} /> };

const newGoal = { groupId: made.goal().groupId, members, me: ADA, names, people: undefined, coins: ["USDC", "XLM"] as const, now: made.NOW, onClose: () => {}, onCreated: () => {} };
export const StartingOne: Story = {
  render: () => <NewGoal {...newGoal} fromVault={false} />,
  play: async () => { await expect(screen.getByRole("button", { name: "Start with passkey" })).toBeDisabled(); },
};
export const AskingTheGroup: Story = { render: () => <NewGoal {...newGoal} fromVault coins={["USDC"]} /> };
export const ItDidNotStart: Story = {
  parameters: { world: world([refused(/\/goals$/, "REQUEST_INVALID", 400)]) },
  render: () => <NewGoal {...newGoal} fromVault={false} />,
  play: async ({ userEvent }) => {
    await userEvent.type(screen.getByLabelText("Name"), "Cabin");
    await userEvent.type(screen.getByRole("textbox", { name: "How much" }), "1000");
    await userEvent.type(screen.getByLabelText("By when"), "2027-03-01");
    await userEvent.selectOptions(screen.getByLabelText("Who gets paid"), ADA);
    await userEvent.click(screen.getByRole("button", { name: "Start with passkey" }));
    await expect(await screen.findByText("It didn't start. Nothing moved.")).toBeVisible();
  },
};

const sheet = { names, onClose: () => {}, onChanged: () => {} };
export const Giving: Story = {
  render: () => <GiveSheet {...sheet} goal={made.goal()} asset={null} />,
  play: async ({ userEvent }) => {
    await userEvent.click(screen.getByRole("button", { name: "100" }));
    await expect(screen.getByRole("button", { name: "Give 100 USDC with passkey" })).toBeEnabled();
  },
};
export const MoreThanIsNeeded: Story = {
  render: () => <GiveSheet {...sheet} goal={made.goal()} asset={null} />,
  play: async ({ userEvent }) => {
    await userEvent.type(screen.getByRole("textbox", { name: "How much" }), "900");
    await expect(screen.getByRole("button", { name: "Give with passkey" })).toBeDisabled();
  },
};
export const YourPart: Story = { render: () => <GiveSheet {...sheet} goal={made.question()} asset={null} /> };
export const TakingBack: Story = { render: () => <TakeBackSheet {...sheet} goal={made.goal()} /> };
export const Cancelling: Story = { render: () => <CancelSheet goal={made.goal()} onClose={() => {}} onChanged={() => {}} /> };

/** Sent earlier, perhaps from another device, and not answered: what the server says, whatever this page remembers. */
const stillChecking = async () => {
  await expect(await screen.findByText(/Sent, not confirmed yet/)).toBeVisible();
  await expect(screen.queryByRole("button", { name: /with passkey/ })).toBeNull();
};
export const GivingStillBeingChecked: Story = {
  render: () => <GiveSheet {...sheet} goal={made.goal({ extra: { pending: ["in"] } })} asset={null} />, play: stillChecking,
};
export const TakingBackStillBeingChecked: Story = { render: () => <TakeBackSheet {...sheet} goal={made.goal({ extra: { pending: ["out"] } })} />, play: stillChecking };
export const CancellingStillBeingChecked: Story = {
  render: () => <CancelSheet goal={made.goal({ extra: { pending: ["cancel"] } })} onClose={() => {}} onChanged={() => {}} />, play: stillChecking,
};
export const StartingStillBeingChecked: Story = { render: () => <NewGoal {...newGoal} fromVault={false} creating />, play: stillChecking };

const flowAt = (state: FlowState): Flow => ({ state, start: async () => {}, confirm: async () => {}, checkAgain: async () => {}, reset: () => {} });
const button = (state: FlowState) => (
  <Sheet title="To the cabin" onClose={() => {}}>
    <Sign flow={flowAt(state)} label="Give 100 USDC with passkey" waiting="Sending. This takes a few seconds." failed="It did not go through. Your money did not move."
      unsure="Do not give again until it is checked." disabled={false} onPress={() => {}} onClose={() => {}} />
  </Sheet>
);
export const WaitingForTheNetwork: Story = {
  render: () => button({ at: "busy", step: "sending" }),
  play: async () => { await expect(screen.getByRole("button", { name: /Sending/ })).toBeDisabled(); },
};
export const WaitingForThePasskey: Story = { render: () => button({ at: "busy", step: "passkey" }) };
export const ItDidNotGoThrough: Story = { render: () => button({ at: "failed", text: "That is more than is still needed." }) };
const earlier = new ApiFailure("EARLIER_APPROVAL_APPLIED", 409, null, `take_back.${"ab".repeat(20)}`);
export const AnEarlierOneWentThrough: Story = {
  render: () => button({ at: "failed", text: "", error: earlier }),
  play: async () => { await expect(screen.getByRole("button", { name: "I have seen it and want to make another" })).toBeEnabled(); },
};
export const WeDoNotKnowYet: Story = {
  render: () => button({ at: "unsure", checking: false }),
  play: async () => { await expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled(); },
};
export const Confirmed: Story = { render: () => button({ at: "done", goalId: made.goal().id, txHash: null }) };
export const Offline: Story = { parameters: { world: { offline: true } }, render: () => button({ at: "idle" }) };

export const LeftTheGroup: Story = {
  args: { outside: true },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Take back" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Give" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Cancel the vault" })).toBeNull();
  },
};
const heldList = (checked: boolean) => ok(/\/goals\/held$/, { goals: [{ id: made.goal().id, groupId: made.goal().groupId, title: "Cabin in March", asset: "USDC", atoms: made.units(200), checked }] });
export const OnTheHomePage: Story = {
  parameters: { world: world([heldList(true)]) }, render: () => <HeldGoals />,
  play: async ({ canvas }) => { await expect(await canvas.findByText("200 USDC")).toBeVisible(); },
};
export const OnTheHomePageNotChecked: Story = { parameters: { world: world([heldList(false)]) }, render: () => <HeldGoals /> };
export const BeforeLeaving: Story = {
  parameters: { world: world([ok(/\/goals$/, { goals: [made.goal()], creating: false })]) },
  render: () => <GoalsStayYours groupId={made.goal().groupId} onOpen={() => {}} />,
  play: async ({ canvas }) => { await expect(await canvas.findByRole("link", { name: "Take back" })).toBeVisible(); },
};
