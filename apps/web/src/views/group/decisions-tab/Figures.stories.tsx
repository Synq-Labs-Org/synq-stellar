import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { AgreedRows, Figures, Glyph } from "./Figures.tsx";
import { agreedRows } from "./plain.ts";
import { decodeParams, fromHex } from "../../../lib/asset-groups-params.ts";
import { BYTES } from "./story-data.ts";
import "../decisions-tab.css";

const decoded = (of: keyof typeof BYTES.rules) => decodeParams(fromHex(BYTES.rules[of].paramsXdr));
const rows = (of: keyof typeof BYTES.rules) => agreedRows(decoded(of));

const meta = {
  title: "Decisions/What we agreed",
  component: AgreedRows,
  subcomponents: { Figures, Glyph },
  parameters: { docs: { description: { component: "The rules in a few lines, from the signed bytes. Not the whole of them." } } },
  decorators: [width(560)],
} satisfies Meta<typeof AgreedRows>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Lending: Story = { args: { rows: rows("lending40") } };
export const AgentDoesNothing: Story = { args: { rows: rows("nothing") } };
export const OneCoinAtAPriceAndWrittenTerms: Story = {
  args: { rows: agreedRows({ ...decoded("lending40"), termsHash: "ab".repeat(32), price: decoded("lending40").price.map((p) => ({ ...p, pricedDeposit: true })) }) },
};
export const Reading: Story = { args: { rows: null, reading: true } };
export const NotKnown: Story = { args: { rows: null } };
export const VeryLargeAmount: Story = { args: { rows: [{ key: "once", label: "Moves at once, at most", figures: [{ text: "922,337,203,685.4775807", coin: "USDC" }, { text: "922,337,203,685.4775807", coin: "XLM" }] }] } };
