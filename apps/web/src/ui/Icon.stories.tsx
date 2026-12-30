import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Icon, type IconName } from "./icons.tsx";

const NAMES: IconName[] = ["right", "left", "search", "down", "up", "chevron", "plus", "people", "cross", "check", "alert", "wallet", "business", "key", "copy", "refresh", "swap", "save", "link"];

const meta = {
  title: "UI/Icon",
  component: Icon,
  parameters: { docs: { description: { component:
    "The app's own line icons. Always decorative: the words or the label beside one carry the meaning, so never use an icon alone without a name on its button." } } },
  args: { name: "wallet", size: 24 },
  argTypes: { name: { control: "select", options: NAMES } },
} satisfies Meta<typeof Icon>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsHiddenFromScreenReaders: Story = {
  name: "Is hidden from screen readers",
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector("svg")).toHaveAttribute("aria-hidden", "true"); },
};
export const EveryIcon: Story = {
  render: () => <div className="row" style={{ flexWrap: "wrap" }}>{NAMES.map((n) => <span key={n} className="row"><Icon name={n} size={20} />{n}</span>)}</div>,
};
