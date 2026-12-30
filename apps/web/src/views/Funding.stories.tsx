import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ADA, GROUP, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { funding, intent } from "../../.storybook/vault.ts";
import { asked } from "../../.storybook/world.ts";
import { Funding } from "./Funding.tsx";

const CREATE = /\/deposit-intents$/;
const ONE = /\/(funding|deposit-intents)\/[0-9a-f]{64}$/;
const capabilities = (status = "AVAILABLE") => ok(/\/v1\/capabilities$/, { capabilities: [{ capability: "funding.cctp", status }] });
const followed = { [`sync.intents.${ADA}.${GROUP}`]: JSON.stringify([{ intentId: intent().intentId, intent: intent() }]) };
const world = { replies: [ok(CREATE, intent()), ok(ONE, funding()), capabilities()] };

const meta = {
  title: "Wallet and payments/Funding",
  component: Funding,
  parameters: { ...view(world, 800), docs: { story: { inline: false, iframeHeight: 800 }, description: { component:
    "Putting money into a group's pool, by one of three routes, and following each deposit. Asking for instructions moves nothing." } } },
  args: { groupId: GROUP, me: ADA },
} satisfies Meta<typeof Funding>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const ask = async ({ canvas, userEvent }: Play) => {
  await userEvent.type(canvas.getByRole("textbox", { name: /Amount/ }), "100");
  await userEvent.click(canvas.getByRole("button", { name: "Get deposit instructions" }));
};

export const Default: Story = {};
export const AsksForDepositInstructionsOnce: Story = {
  name: "Asks for deposit instructions once",
  play: async (play) => {
    await ask(play);
    await waitFor(() => expect(asked.filter((a) => a.method === "POST" && CREATE.test(a.path))).toHaveLength(1));
    await waitFor(async () => expect(await play.canvas.findByRole("article", { name: /^Deposit/ })).toBeVisible());
  },
};
export const BadAmount: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: /Amount/ }), "0.00000001");
    await expect(canvas.getByRole("button", { name: "Get deposit instructions" })).toBeDisabled();
  },
};
export const NoMandateYet: Story = {
  parameters: { world: { replies: [refused(CREATE, "MANDATE_NOT_OPEN", 409), capabilities()] } },
  play: async (play) => { await ask(play); await waitFor(async () => expect(await play.canvas.findByText(/no mandate in force/)).toBeVisible()); },
};
export const BridgeBlocked: Story = {
  parameters: { world: { replies: [capabilities("BLOCKED_PROVIDER")] } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText(/blocked by the provider/)).toBeVisible()); },
};
export const FollowingADeposit: Story = { parameters: { world: { ...world, local: followed } } };
export const DepositNotRead: Story = { parameters: { world: { local: followed, replies: [refused(ONE, "INTERNAL", 500), capabilities()] } } };
export const Phone: Story = { parameters: { world: { ...world, local: followed } }, globals: { viewport: { value: "phone", isRotated: false } } };
