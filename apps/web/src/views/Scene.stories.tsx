import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { view } from "../../.storybook/frames.tsx";
import { Scene } from "./Auth.tsx";

const meta = {
  title: "Sign-in and account/Scene",
  component: Scene,
  parameters: { ...view({}, 640), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "The orb beside the sign-in card. Decoration only, with no figures; never put it where it could read as a balance." } } },
  decorators: [(Story) => <main className="auth"><Story /></main>],
} satisfies Meta<typeof Scene>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsHiddenFromScreenReaders: Story = {
  name: "Is hidden from screen readers",
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector(".scene")).toHaveAttribute("aria-hidden", "true"); },
};
