import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, RAVI, refused } from "../../.storybook/example.ts";
import { request } from "../../.storybook/requests.ts";
import { asked } from "../../.storybook/world.ts";
import { RequestForm } from "./RequestCards.tsx";
import { Missing, Wrote } from "./Filled.tsx";

const CREATE = /\/payment-requests$/;

const meta = {
  title: "Wallet and payments/RequestForm",
  component: RequestForm,
  parameters: { world: { replies: [ok(CREATE, request({ direction: "OUTGOING" }))] }, docs: { description: { component:
    "Asks a contact for money. It moves nothing; use the send screen to pay somebody." } } },
  args: { personId: RAVI, onSent: fn() },
} satisfies Meta<typeof RequestForm>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const fill = async ({ canvas, userEvent }: Play) => {
  await userEvent.type(canvas.getByRole("textbox", { name: "Amount" }), "42.5");
  await userEvent.click(canvas.getByRole("button", { name: "Send request" }));
};

export const Default: Story = {};
export const SendsARequestWithTheExactAmount: Story = {
  name: "Sends a request with the exact amount",
  play: async (play) => {
    await fill(play);
    await waitFor(() => expect(play.args.onSent).toHaveBeenCalled());
    const [sent] = asked.filter((a) => CREATE.test(a.path));
    await expect(sent!.body).toMatchObject({ amountAtoms: "425000000", note: null, expiresInSeconds: 604800 });
  },
};
export const NoAmount: Story = {
  play: async ({ canvas, userEvent, args }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(canvas.getByRole("alert")).toBeVisible());
    await expect(args.onSent).not.toHaveBeenCalled();
    await expect(asked).toHaveLength(0);
  },
};
export const HiddenCharactersInNote: Story = {
  play: async (play) => {
    await play.userEvent.click(play.canvas.getByRole("textbox", { name: "Note" }));
    await play.userEvent.paste("rent \u202Eeur");
    await fill(play);
    await waitFor(() => expect(play.canvas.getByRole("alert")).toBeVisible());
    await expect(asked).toHaveLength(0);
  },
};
export const Sending: Story = {
  parameters: { world: { replies: [never(CREATE)] } },
  play: async (play) => { await fill(play); await expect(await play.canvas.findByRole("button", { name: "Sending…" })).toBeDisabled(); },
};
export const Refused: Story = {
  parameters: { world: { replies: [refused(CREATE, "REQUEST_LIMIT", 429)] } },
  play: async (play) => {
    await fill(play);
    await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible());
    await expect(play.args.onSent).not.toHaveBeenCalled();
  },
};
export const Offline: Story = { parameters: { world: { offline: true } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
export const FilledFromACard: Story = {
  args: { filled: { asset: "USDC", amount: "12", assetNote: <Wrote words="USDC" />, amountNote: <Wrote words="12" /> } },
};
export const FilledWithoutAnAmount: Story = {
  args: { filled: { asset: "XLM", amount: null, assetNote: <Wrote words="xlm" />, amountNote: <Missing sentence="No amount is written." /> } },
};
export const NobodyChosen: Story = {
  args: { personId: null },
  play: async (play) => { await fill(play); await expect(await play.canvas.findByRole("alert")).toHaveTextContent("Choose who to ask."); },
};
