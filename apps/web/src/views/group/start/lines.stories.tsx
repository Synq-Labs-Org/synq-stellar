import type { Meta, StoryObj } from "@storybook/react-vite";
import { within } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { lendTerms, LEND } from "./agent.tsx";
import { EveryProposed, PoolNotes, RuleList } from "./lines.tsx";
import { useSignedPools } from "../../asset-groups/PoolCheck.tsx";
import { REVIEWED_POOL_CODE, type CodeCheck } from "./pools.ts";
import { LONG_NAME } from "./stories.data.ts";
import { shownOf } from "./words.ts";
import "./start.css";

const POOL = "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW";
const meta = {
  title: "Groups/Getting started/The rules in lines",
  component: RuleList,
  subcomponents: { EveryProposed, PoolNotes },
  args: { shown: shownOf(null, "MIXED") },
  parameters: { docs: { description: { component: "The rules in a few lines before signing, and every one behind a button." } } },
  decorators: [width(460)],
} satisfies Meta<typeof RuleList>;

export default meta;
type Story = StoryObj<typeof meta>;
const lent = shownOf(lendTerms({ ...LEND, pool: POOL }, "MIXED").terms, "MIXED");

export const AgentOnlyHolds: Story = {};
export const LendsALittle: Story = { args: { shown: lent } };
export const EveryRule: Story = {
  render: () => <EveryProposed shown={lent} mode="MIXED" founders={["Ada Example", LONG_NAME]} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Read every rule" }));
    await within(document.body).findByRole("dialog", { name: "Every rule" });
  },
};

const terms = lendTerms({ ...LEND, pool: POOL }, "MIXED").terms;
/** Every power at once: moving, lending, paying, adding at a price. */
export const EveryPower: Story = {
  args: {
    shown: shownOf({
      ...terms, payee: `G${"A".repeat(55)}`,
      limits: { ...terms.limits, USDC: { ...terms.limits.USDC!, expenseMaxOpAtoms: "50000000", expenseMaxPeriodAtoms: "200000000" } },
      price: {
        pricedDeposit: true, haircutBps: 200, maxDivergenceBps: 200, minRate: "500000", maxRate: "50000000", op: { bps: 200, amountAtoms: "1000000000" },
        member: { bps: 300, amountAtoms: "2000000000" }, period: { bps: 500, amountAtoms: "5000000000" }, lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
      },
    }, "MIXED"),
  },
};

const address = (letter: string) => `C${letter.repeat(55)}`;
const CHECKS: Record<string, CodeCheck> = { [POOL]: "reviewed", [address("A")]: "reviewed", [address("B")]: "other", [address("D")]: "unread", [address("E")]: "reading" };
/** From Sync's list, typed in, running other code, not checkable, and being checked. */
export const PoolsBeforeProposing: Story = {
  render: () => <PoolNotes addresses={Object.keys(CHECKS)} known={[{ address: POOL, name: "Blend lending pool" }]} check={(a) => CHECKS[a]!} onAgain={() => {}} />,
};

/** The same pools as the one who signs second is told of them. */
export const PoolsBeforeSigning: Story = {
  render: () => <PoolNotes signing addresses={Object.keys(CHECKS)} known={[]} check={(a) => CHECKS[a]!} onAgain={() => {}} />,
};
function Signer() {
  return <>{useSignedPools([{ pool: address("D"), wasmHash: REVIEWED_POOL_CODE }]).view}</>;
}
/** The pool's code cannot be read: it is said, and signing waits until that is read. */
export const PoolNotKnownBeforeSigning: Story = {
  render: () => <Signer />,
  play: async ({ canvasElement }) => {
    await within(canvasElement).findByRole("checkbox", { name: "I have read this and will sign without the check" }, { timeout: 8000 });
  },
};
/** The signed rules carry another code hash than the reviewed one: held with no box to tick away. */
export const PoolOtherHashBeforeSigning: Story = {
  render: () => <>{useSignedPools([{ pool: POOL, wasmHash: "77".repeat(32) }]).view}</>,
};
