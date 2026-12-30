import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { never, refused, SIGNED, TX } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { SWAP_ID, swapStartedHere, swapWorld } from "../../../.storybook/swaps.ts";
import { asked, prompts } from "../../../.storybook/world.ts";
import { SwapReview } from "./SwapReview.tsx";

const AUTHORISE = /\/authorizations$/;
const world = swapWorld();
const instead = (...first: NonNullable<typeof world.replies>) => ({ ...world, replies: [...first, ...world.replies!] });

const meta = {
  title: "Wallet and payments/SwapReview",
  component: SwapReview,
  parameters: { ...view(world, 900), layout: "padded", docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "One swap: what was quoted, its approval and what became of it. No second approval is asked while an earlier one can still land." } } },
  beforeEach: swapStartedHere,
  args: { id: SWAP_ID },
} satisfies Meta<typeof SwapReview>;

export default meta;
type Story = StoryObj<typeof meta>;
type Canvas = Parameters<NonNullable<Story["play"]>>[0]["canvas"];

const approve = async (canvas: Canvas) => {
  const button = await canvas.findByRole("button", { name: "Approve swap with passkey" });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  await userEvent.click(button);
};

export const Default: Story = {};
export const ApprovesASwapOnce: Story = {
  name: "Approves a swap once",
  play: async ({ canvas }) => {
    await approve(canvas);
    await waitFor(() => expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(1));
    await expect(prompts).toHaveLength(1);
  },
};
export const HeadingsInOrder: Story = {
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("heading", { level: 2, name: "Covered by your signature" })).toBeVisible()); },
};
export const Reading: Story = { parameters: { world: instead(never(/\/asset-swaps\/[0-9a-f]+$/)) } };
export const NotRead: Story = { parameters: { world: instead(refused(/\/asset-swaps\/[0-9a-f]+$/, "RESOURCE_NOT_FOUND", 404)) } };
export const Checking: Story = { parameters: { world: instead(never(/signing-payload$/)) } };
/** The least received that is shown is not the one in the bytes to be signed: the check runs and refuses. */
export const CheckRefuses: Story = {
  parameters: { world: swapWorld({ minOutputAtoms: "11400000" }) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("Signing is blocked.")).toBeVisible());
    await expect(prompts).toHaveLength(0);
  },
};
export const PasskeyRefused: Story = {
  parameters: { world: { ...world, passkey: "refused" } },
  play: async ({ canvas }) => {
    await approve(canvas);
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out/)).toBeVisible());
    await expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(0);
  },
};
export const OutcomeNotKnown: Story = {
  parameters: { world: instead([AUTHORISE, () => Promise.reject(new TypeError("Failed to fetch"))]) },
  play: async ({ canvas }) => {
    await approve(canvas);
    await userEvent.click(await canvas.findByRole("button", { name: "Ask for the result of this same swap" }));
    await waitFor(() => expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(2));
    const [first, second] = asked.filter((a) => AUTHORISE.test(a.path));
    await expect(second!.body).toEqual(first!.body);
    await expect(prompts).toHaveLength(1);
  },
};
export const Expired: Story = { parameters: { world: { ...world, now: SIGNED.now + 3_600_000 } } };
export const ApprovedNotSent: Story = { parameters: { world: swapWorld({ state: "SIGNED", next: ["SUBMIT"] }) } };
export const Confirmed: Story = { parameters: { world: swapWorld({ state: "CONFIRMED", closed: true, next: [], receivedAtoms: "11350000", txHash: TX }) } };
export const NotKnown: Story = { parameters: { world: swapWorld({ state: "UNKNOWN", next: [] }) } };
export const Offline: Story = { parameters: { world: { ...world, offline: true } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
