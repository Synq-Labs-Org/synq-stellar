import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../.storybook/frames.tsx";
import { decodeParams, fromHex } from "../../lib/asset-groups-params.ts";
import { RulesWords } from "./RulesWords.tsx";
import { BYTES, NOW } from "../group/decisions-tab/story-data.ts";

const decoded = (of: keyof typeof BYTES.rules) => decodeParams(fromHex(BYTES.rules[of].paramsXdr));
const meta = {
  title: "Decisions/Rules in words",
  component: RulesWords,
  args: { params: decoded("lending40"), written: null, nameOf: (address: string) => address, now: NOW },
  parameters: { docs: { description: { component: "Every term, made from the bytes that are signed. Nothing is the server's wording." } } },
  decorators: [width(480)],
} satisfies Meta<typeof RulesWords>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Rules: Story = {};
export const Changes: Story = { args: { params: decoded("lending30"), before: decoded("lending40") } };
/** Rules that allow more than the ones in force: named above the list, and the dates come last. */
export const Looser: Story = { args: { params: decoded("more"), before: decoded("lending40") } };
export const NothingAllowed: Story = { args: { params: decoded("nothing") } };
export const WrittenTermsMissing: Story = { args: { written: "Something else" } };
