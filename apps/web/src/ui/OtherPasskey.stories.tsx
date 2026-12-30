import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { passkeyList } from "../../.storybook/passkeys.ts";
import { OtherPasskey } from "./OtherPasskey.tsx";

const LIST = /\/v1\/account\/passkeys$/;

const meta = {
  title: "UI/OtherPasskey",
  component: OtherPasskey,
  parameters: { world: { replies: [ok(LIST, passkeyList(2))] }, docs: { description: { component:
    "Offers another of the member's passkeys beside an approval, only when there is one that can sign it. It adds no authority; do not use it anywhere else." } } },
  args: { used: passkeyList(1).passkeys[0]!.credentialId, disabled: false, onPick: fn() },
} satisfies Meta<typeof OtherPasskey>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const PicksAnotherPasskey: Story = {
  name: "Picks another passkey",
  play: async ({ args, canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Use another passkey" }));
    await expect(args.onPick).toHaveBeenCalledWith(passkeyList(2).passkeys[1]!.credentialId);
  },
};
const nothing: Story["play"] = async ({ canvas }) => {
  await new Promise((done) => setTimeout(done, 200));
  await expect(canvas.queryByRole("button")).toBeNull();
};
export const OnlyOnePasskey: Story = { parameters: { world: { replies: [ok(LIST, passkeyList(1))] } }, play: nothing };
export const ListNotRead: Story = { parameters: { world: { replies: [refused(LIST)] } }, play: nothing };
export const Loading: Story = { parameters: { world: { replies: [never(LIST)] } }, play: nothing };
export const Disabled: Story = { args: { disabled: true } };
