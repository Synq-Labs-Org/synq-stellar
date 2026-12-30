import type { Meta, StoryObj } from "@storybook/react-vite";
import { page, view } from "../../../../.storybook/frames.tsx";
import { GettingStarted, Start } from "./GettingStarted.tsx";
import { at, groupPage, never, notStarted, refused, serve, world } from "./stories.data.ts";

const meta = {
  title: "Groups/Getting started/Page",
  component: GettingStarted,
  subcomponents: { Start },
  parameters: {
    ...view(world({ asset: notStarted }, { hash: at("vault") }), 760),
    docs: { description: { component: "What stands on a tab while the group is not open." } },
  },
  decorators: [page("vault")],
  render: groupPage("vault"),
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const NotSetUp: Story = {};
export const SetUpWithoutRules: Story = { parameters: { world: world({}, { hash: at("vault") }) } };
export const Reading: Story = { parameters: { world: { hash: at("vault"), replies: [never(/\/asset-vault$/), ...serve()] } } };
export const NotReadable: Story = { parameters: { world: { hash: at("vault"), replies: [refused(/\/asset-vault$/), ...serve()] } } };
