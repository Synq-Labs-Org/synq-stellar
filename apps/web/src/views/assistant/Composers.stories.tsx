import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ComponentProps } from "react";
import { expect, fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { GroupComposer } from "./Composers.tsx";

function Typed(props: ComponentProps<typeof GroupComposer>) {
  const [value, setValue] = useState(props.value);
  return <GroupComposer {...props} value={value} onChange={setValue} />;
}

const meta = {
  title: "Sync/Group box",
  component: GroupComposer,
  args: { value: "", onChange: fn(), onSend: fn(), onOnlyMe: fn(), onSettings: fn(), off: null },
  argTypes: { lead: { control: false }, warning: { control: false } },
  parameters: { docs: { description: { component: "The group's message box with Sync in it. It can post to the group and can do nothing with private words." } } },
  render: (args) => <Typed {...args} />,
  decorators: [width(560)],
} satisfies Meta<typeof GroupComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};
export const Menu: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Message" }), "@");
    await expect(canvas.getAllByRole("option")).toHaveLength(3);
  },
};
export const MenuWithSyncOff: Story = { args: { off: "Sync is off in this group." }, play: Menu.play! };
export const EveryoneSees: Story = { args: { value: "@Sync what do we hold?" } };
export const PrivateWordsWaiting: Story = { args: { warning: <p className="sync-hint"><span>Your private words were not posted.</span><button type="button">Go back</button></p> } };
export const WithoutSync: Story = { render: () => <GroupComposer value="" onChange={fn()} onSend={fn()} /> };
