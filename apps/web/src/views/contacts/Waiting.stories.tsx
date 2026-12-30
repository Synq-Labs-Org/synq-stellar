import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { quietActions } from "../../../.storybook/contacts.ts";
import { view } from "../../../.storybook/frames.tsx";
import { somePeople } from "../../../.storybook/people.ts";
import { Waiting, waitsOf } from "./Waiting.tsx";

const meta = {
  title: "Contacts/Waiting",
  component: Waiting,
  parameters: view({}, 300),
  decorators: [(Story) => <div className="contacts"><Story /></div>],
  args: { waits: waitsOf(somePeople), at: 0, busy: false, actions: quietActions(), onNext: fn() },
  argTypes: { actions: { control: false }, waits: { control: false } },
} satisfies Meta<typeof Waiting>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The card over the sky: one waiting thing at a time, with a way to the next. */
export const Default: Story = {};
export const MovesToTheNextOneWaiting: Story = {
  name: "Moves to the next one waiting",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Next waiting, 1/2" }));
    await expect(args.onNext).toHaveBeenCalled();
  },
};
export const Second: Story = { args: { at: 1 } };
export const OnlyOne: Story = { args: { waits: waitsOf(somePeople).slice(0, 1) } };
