import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { active } from "../group/start/stories.data.ts";
import { RulesForm } from "./RulesForm.tsx";
import type { AssetTermsDto, DraftRuleChange, DraftRuleField } from "@sync-stellar/schemas";
import { keep, ruleField, rules, said } from "../../../test/draft-fixtures.ts";
import { GROUP } from "../../../.storybook/example.ts";
import { fillRules } from "../../lib/asset-groups-rules.ts";

const meta = {
  title: "Groups/Rules/Editor",
  component: RulesForm,
  args: { mode: "MIXED", from: null, pricedDeployed: false, onPropose: fn(), onCancel: fn() },
  parameters: { docs: { description: { component: "A copy of the rules, one row at a time. Nothing changes until the proposal is signed." } } },
  decorators: [width(900)],
} satisfies Meta<typeof RulesForm>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FirstRules: Story = { args: { title: "", cancel: false } };
export const ARowOpen: Story = {
  args: { title: "", cancel: false },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "At once Nothing" }));
    await expect(canvas.getByLabelText("Most in one action, USDC")).toBeVisible();
  },
};
export const ChangingRulesInForce: Story = { args: { from: active } };
export const RulesEndingSoon: Story = { args: { from: { ...active, expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), agentExpiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString() } } };
export const UsdcOnly: Story = { args: { mode: "USDC_ONLY" } };
export const XlmOnly: Story = { args: { mode: "XLM_ONLY" } };
export const WithPricedAdding: Story = { args: { pricedDeployed: true } };

/* Opened from a card: what was written is in the fields, and what was not filled says why. */
const card = (fields: DraftRuleField[], changes: DraftRuleChange[], byHand: string[] = []) => {
  const from = active as unknown as AssetTermsDto;
  const draft = rules(GROUP, null, fields, changes, byHand);
  const values = fillRules({ mode: "MIXED", terms: from, now: Date.now() }, changes).draft;
  return { from, draft: values, asked: { note: { state: "filled" as const }, filled: { draft, values, hash: from.hash } } };
};
const once: DraftRuleChange = { from: "message", rule: "maxAction", coin: "USDC", atoms: "1000000000" };
const days: DraftRuleChange = { from: "message", rule: "agentDays", days: 30 };

export const FilledFromACard: Story = {
  args: card([ruleField(keep(3000), [said("keep 30% in cash"), said("yes, 30% in cash", null, { who: "MEMBER", name: "Ravi Example", same: true })]), ruleField(days, [said("let the agent act for 30 days")])], [keep(3000), days],
    ["Expense limits are changed by hand in the form."]),
};
export const FilledForBothCoins: Story = {
  args: card([ruleField(keep(3000), [said("keep 30% in cash")]), ruleField(keep(3000, "XLM"), [said("keep 30% in cash")])], [keep(3000), keep(3000, "XLM")]),
};
export const DifferentFiguresWritten: Story = {
  args: card([ruleField(keep(3000), [said("keep 30% in cash", keep(3000)), said("Keep 50% in cash", keep(5000), { who: "MEMBER", name: "Ravi Example" })],
    { filled: false, why: "DIFFERENT", sentence: "Different figures were written. Nothing was chosen for you." })], []),
};
export const MoreAtOnceThanAPeriodAllows: Story = { args: card([ruleField(once, [said("at most 100 usdc at once")])], [once]) };

/* Opened from an options card. */
const optionFrom = active as unknown as AssetTermsDto;
const optionValues = fillRules({ mode: "MIXED", terms: optionFrom, now: Date.now() }, [
  { rule: "minLiquidBps", coin: "USDC", bps: 4_000, from: "option" },
  { rule: "agentDays", days: 30, from: "option" },
]).draft;

export const FilledFromOptionMorePower: Story = {
  args: {
    from: optionFrom,
    draft: optionValues,
    optionAsked: {
      note: { state: "filled" },
      filled: {
        coin: "USDC",
        name: "40% in cash",
        worst: "Up to all 120 USDC lent can be lost or stuck.",
        morePower: true,
        hash: optionFrom.hash,
      },
    },
  },
};

export const OptionAlreadyTyped: Story = {
  args: {
    from: optionFrom,
    optionAsked: {
      note: {
        state: "ask",
        option: {
          coin: "USDC",
          name: "40% in cash",
          worst: "Up to all 120 USDC lent can be lost or stuck.",
          morePower: true,
          hash: optionFrom.hash,
        },
        onReplace: fn(),
        onKeep: fn(),
      },
      filled: null,
    },
  },
};

export const OptionRefused: Story = {
  args: {
    from: optionFrom,
    optionAsked: {
      note: { state: "refused", sentence: "That option could not be found." },
      filled: null,
    },
  },
};

export const OptionChanged: Story = {
  args: {
    from: optionFrom,
    optionAsked: {
      note: { state: "mismatch" },
      filled: null,
    },
  },
};
