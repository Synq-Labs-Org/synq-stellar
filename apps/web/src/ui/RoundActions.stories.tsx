import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { RoundAction, RoundActions } from "./RoundActions.tsx";

const add = fn();
const out = fn();

const meta = {
  title: "UI/RoundActions",
  component: RoundActions,
  subcomponents: { RoundAction },
  args: {
    children: <>
      <RoundAction icon="plus" label="Add money" first onClick={add} />
      <RoundAction icon="up" label="Take out" onClick={out} />
    </>,
  },
  parameters: { docs: { description: { component: "A page's few actions, each a circle with its word under it. The first one is the main act. With `href` an action is a link." } } },
} satisfies Meta<typeof RoundActions>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Buttons: Story = {
  play: async ({ canvas, userEvent }) => {
    add.mockClear();
    out.mockClear();
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: "Add money" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.tab();
    await userEvent.keyboard(" ");
    await expect(add).toHaveBeenCalledTimes(1);
    await expect(out).toHaveBeenCalledTimes(1);
  },
};
export const Links: Story = { args: { children: <><RoundAction icon="plus" label="Add money" first href="#/add" /><RoundAction icon="up" label="Take out" href="#/out" /></> } };
/** A link that cannot be used is drawn as a button that is off. */
export const Disabled: Story = {
  args: { children: <><RoundAction icon="plus" label="Add money" first href="#/add" disabled /><RoundAction icon="up" label="Take out" onClick={out} /></> },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Add money" })).toBeDisabled(); },
};
