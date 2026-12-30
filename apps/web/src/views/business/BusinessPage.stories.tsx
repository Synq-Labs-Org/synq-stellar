import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ADA, ago, EVERYTHING, json, never, ok, refused, uuid } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { business, BUSINESS, invoice, LONG_BUSINESS } from "../../../.storybook/invoices.ts";
import { somePeople } from "../../../.storybook/people.ts";
import type { Reply, World } from "../../../.storybook/world.ts";
import { BusinessView } from "./BusinessPage.tsx";

const ONE = /\/v1\/businesses\/[^/]+$/;
const world = (of = business(), invoices: Reply = [/\/invoices$/, async () => json({ invoices: [await invoice()] })], confirmWith = ["PASSKEY"]): World => ({ replies: [
  ok(ONE, of), invoices,
  ok(/\/audit$/, { entries: [{ action: "CREATED", actorId: ADA, subjectId: null, detail: {}, at: ago(9000) }] }),
  ok(/\/v1\/me\/login-methods$/, { email: null, wallets: [], passkeys: confirmWith.length, confirmWith }),
  ok(/\/v1\/account$/, { smartAccount: null, passkeys: [], deployment: null }),
  ok(/\/v1\/people$/, somePeople),
  ok(/\/v1\/auth\/step-up\/challenge$/, { challengeId: uuid("1"), publicKey: { challenge: "AAAA", rpId: "localhost", allowCredentials: [] }, expiresAt: ago(-5) }),
] });

const meta = {
  title: "Business/BusinessView",
  component: BusinessView,
  args: { id: BUSINESS },
  parameters: { ...view(world(), 1200), docs: { description: { component: "One business: receiving address, roles, invoices, members and the record of changes. Changing roles or the address needs a fresh proof. No money can be sent from here." } } },
  decorators: [page("business")],
} satisfies Meta<typeof BusinessView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Viewer: Story = { parameters: { world: world(business({ roles: ["VIEWER"], members: [] })) } };
export const NoReceivingAddress: Story = { parameters: { world: world(business({ receiving: null }), ok(/\/invoices$/, { invoices: [] })) } };
export const LongName: Story = { parameters: { world: world(business({ name: LONG_BUSINESS })) } };
export const NoWayToConfirm: Story = { parameters: { world: world(business(), undefined, []) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const Refused: Story = { parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404), refused(EVERYTHING)] } } };
export const InvoicesNotRead: Story = { parameters: { world: world(business(), refused(/\/invoices$/, "INTERNAL", 500)) } };
export const AddressWithoutAnAccount: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Use my current verified address" }));
    await waitFor(async () => expect(await canvas.findByText(/Your account is not created/)).toBeVisible());
  },
};
