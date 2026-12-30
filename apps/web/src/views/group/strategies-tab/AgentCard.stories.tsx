import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import type { AssetBalances } from "@sync-stellar/schemas";
import { decodeParams, fromHex, type AssetParams } from "../../../lib/asset-groups-params.ts";
import { AgentCard } from "./AgentCard.tsx";
import { BYTES } from "../decisions-tab/story-data.ts";
import "../decisions-tab.css";
import "../strategies-tab.css";

const decoded = (of: keyof typeof BYTES.rules) => decodeParams(fromHex(BYTES.rules[of].paramsXdr));
const held = (lent: string): AssetBalances => ({ assets: [{ asset: "USDC", inPoolsAtoms: lent }] } as unknown as AssetBalances);
/** May lend nothing, and may pay expenses. */
const paysOnly = (): AssetParams => {
  const p = decoded("nothing");
  const [usdc, xlm] = p.assets;
  return { ...p, expensePayee: [p.members[0]!], assets: [{ ...usdc, maxAction: 5_000_000_000n, maxPeriodSpend: 5_000_000_000n, agentBudget: 50_000_000_000n, expenseMaxOp: 5_000_000_000n, expenseMaxPeriod: 5_000_000_000n }, xlm] };
};
const meta = {
  title: "Strategies/The agent",
  component: AgentCard,
  args: { state: "On", params: decoded("lending40"), balances: held("0"), paused: false, stopped: false, onStop: fn(), changeHref: null },
  parameters: { docs: { description: { component: "What the agent may do, from the signed bytes, and the way to stop it." } } },
  decorators: [width(640)],
} satisfies Meta<typeof AgentCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const On: Story = {};
export const MayNotLend: Story = { args: { params: decoded("nothing"), changeHref: "#/g/x/mandate" } };
export const PaysExpensesButMayNotLend: Story = { args: { params: paysOnly(), balances: held("4000000000") } };
export const BalancesNotRead: Story = { args: { params: decoded("nothing"), balances: null } };
export const Paused: Story = { args: { state: "Paused", paused: true } };
export const Stopped: Story = { args: { state: "Stopped", stopped: true } };
export const Ended: Story = { args: { state: "Ended" } };
export const NotKnown: Story = { args: { state: "Not known", params: null } };
