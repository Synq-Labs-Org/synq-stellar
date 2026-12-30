import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen } from "storybook/test";
import { view } from "../../../.storybook/frames.tsx";
import { Foot, Glyph, Question, Safe, Status, Warn } from "./parts.tsx";

const meta = {
  title: "Leaving/Question parts",
  component: Question,
  subcomponents: { Safe, Warn, Foot, Status, Glyph },
  args: {
    title: "Keep this?", step: "asking", onClose: fn(),
    children: <>
      <Warn>Read this first.</Warn>
      <Safe>Nothing here moves money.</Safe>
      <Status>Checking</Status>
      <p><Glyph name="info" /> A sign of its own.</p>
      <Foot><button type="button" data-safe="" className="q-safe-button">Keep</button><button type="button" className="q-danger">Erase</button></Foot>
    </>,
  },
  parameters: { ...view({}), docs: { description: { component: "The dialog and the lines the three questions are built from." } } },
} satisfies Meta<typeof Question>;

export default meta;
type Story = StoryObj<typeof meta>;

export const All: Story = {
  play: async ({ args, userEvent }) => {
    await expect(screen.getByRole("button", { name: "Keep" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect(args.onClose).toHaveBeenCalled();
  },
};
export const Locked: Story = {
  args: { locked: true },
  play: async ({ args, userEvent }) => { await userEvent.keyboard("{Escape}"); await expect(args.onClose).not.toHaveBeenCalled(); },
};
