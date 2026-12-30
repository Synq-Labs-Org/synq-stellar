import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { availability, swapOf, swapWorld } from "../../../.storybook/swaps.ts";
import { asked } from "../../../.storybook/world.ts";
import { SwapStart } from "./Swap.tsx";

const SWAPS = /\/asset-swaps$/;
const AVAILABLE = /\/swap-availability$/;
const lost = [SWAPS, (a: { method: string }) => a.method === "POST" ? Promise.reject(new TypeError("Failed to fetch")) : new Response(JSON.stringify({ swaps: [] }), { headers: { "content-type": "application/json" } })] as const;
const world = swapWorld({}, [lost as never]);
const instead = (...first: NonNullable<typeof world.replies>) => ({ ...world, replies: [...first, ...world.replies!] });

const meta = {
  title: "Wallet and payments/SwapStart",
  component: SwapStart,
  parameters: { ...view(world, 800), docs: { story: { inline: false, iframeHeight: 800 }, description: { component:
    "Asking for a quote to swap XLM and USDC. Nothing is filled in for you and nothing is approved here." } } },
  args: { sheet: false },
} satisfies Meta<typeof SwapStart>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** The answer was lost: asking again uses the same key. */
export const RepeatUsesTheSameKey: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: /Amount of XLM/ }), "10");
    const quote = canvas.getByRole("button", { name: "Get a quote" });
    await waitFor(() => expect(quote).toBeEnabled());
    const sent = () => asked.filter((a) => a.method === "POST" && SWAPS.test(a.path));
    await userEvent.click(quote);
    await canvas.findByRole("alert");
    await userEvent.click(quote);
    await waitFor(() => expect(sent()).toHaveLength(2));
    await expect(sent()[1]!.key).toBe(sent()[0]!.key);
  },
};
export const InTheSheet: Story = { args: { sheet: true } };
export const NotEnough: Story = {
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("You hold XLM");
    await userEvent.type(canvas.getByRole("textbox", { name: /Amount of XLM/ }), "5000");
    await waitFor(() => expect(canvas.getByText(/You do not hold enough XLM/)).toBeVisible());
  },
};
export const OneStillOpen: Story = { parameters: { world: instead(ok(SWAPS, { swaps: [swapOf({ state: "SUBMITTED", next: [] })] })) } };
export const PastSwaps: Story = { parameters: { world: instead(ok(SWAPS, { swaps: [swapOf({ state: "CONFIRMED", closed: true, next: [], receivedAtoms: "11350000" })] })) } };
export const SwapsOff: Story = { parameters: { world: instead(ok(AVAILABLE, { ...availability, status: "DISABLED", reason: "swaps.route" })) } };
export const Checking: Story = { parameters: { world: instead(never(AVAILABLE)) } };
export const NotRead: Story = { parameters: { world: instead(refused(AVAILABLE, "INTERNAL", 500), refused(/\/me\/balances$/, "INTERNAL", 500)) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
