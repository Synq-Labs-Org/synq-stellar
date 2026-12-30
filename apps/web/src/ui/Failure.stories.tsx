import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { ok, refused, TX } from "../../.storybook/example.ts";
import { asked } from "../../.storybook/world.ts";
import { ApiFailure } from "../lib/api.ts";
import { Failure } from "./components.tsx";

const refusal = (code: string, field: string | null = null) => new ApiFailure(code, 409, "example-request", field);
const EARLIER = `deposit.${TX}`;
const ACK = /\/v1\/approvals\/acknowledgement$/;

const meta = {
  title: "UI/Failure",
  component: Failure,
  parameters: { world: { replies: [ok(ACK, { ok: true })] }, docs: { description: { component:
    "A refusal or failure in plain words, naming what did not work. Give it whatever was thrown; it shows nothing for no error. Do not use it for a result that is not known, which has its own words." } } },
  args: { what: "Deposit", error: refusal("OPERATION_EXPIRED") },
  argTypes: { error: { control: false } },
} satisfies Meta<typeof Failure>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheErrorCode: Story = {
  name: "Shows the error code",
  play: async ({ canvas }) => { await expect(canvas.getByRole("alert")).toHaveTextContent("OPERATION_EXPIRED"); },
};
export const NoError: Story = {
  args: { error: null },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("alert")).toBeNull(); },
};
export const PasskeyRefused: Story = { args: { error: new DOMException("no", "NotAllowedError") } };
export const PasskeyUnsupported: Story = { args: { error: new Error("PASSKEYS_UNSUPPORTED") } };
export const PasskeyAlreadyThere: Story = { args: { error: new DOMException("no", "InvalidStateError") } };
export const PasskeyWrongAddress: Story = { args: { error: new DOMException("no", "SecurityError") } };
export const BytesDoNotMatch: Story = { args: { error: new Error("PAYLOAD_MISMATCH: another amount") } };
export const BrokeInTheBrowser: Story = { args: { error: new TypeError("x is not a function") } };
export const NoAnswer: Story = { args: { error: new ApiFailure("NETWORK") } };
export const ServiceUnavailable: Story = { args: { error: refusal("CAPABILITY_UNAVAILABLE") } };
export const RecipientNotActivated: Story = { args: { error: refusal("PAYMENT_NOT_POSSIBLE", "RECIPIENT_NOT_ACTIVATED") } };
export const FeeAllowanceUsedUp: Story = { args: { error: refusal("FEE_UNAVAILABLE", "SPONSOR_BUDGET_EXHAUSTED") } };
export const PasskeyNeeded: Story = {
  args: { error: refusal("CONFIRMATION_REQUIRED", "PASSKEY_REQUIRED") },
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Security" })).toHaveAttribute("href", "#/security"); },
};
export const EarlierApprovalStillLive: Story = { args: { error: refusal("EARLIER_APPROVAL_LIVE", "90") } };
export const NamesAField: Story = { args: { error: refusal("VALIDATION_FAILED", "amountAtoms") } };
export const EarlierWentThrough: Story = {
  args: { error: refusal("EARLIER_APPROVAL_APPLIED", EARLIER) },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: "I have seen it and want to make another" }));
    await waitFor(async () => expect(await canvas.findByText(/Noted/)).toBeVisible());
    await expect(asked.filter((a) => ACK.test(a.path))).toHaveLength(1);
  },
};
export const EarlierNotChecked: Story = { args: { error: refusal("EARLIER_APPROVAL_UNCHECKED", EARLIER) } };
export const AcknowledgementNotSaved: Story = {
  args: { error: refusal("EARLIER_APPROVAL_APPLIED", EARLIER) },
  parameters: { world: { replies: [refused(ACK, "INTERNAL", 500)] } },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: "I have seen it and want to make another" }));
    await waitFor(async () => expect(await canvas.findByText(/could not be saved/)).toBeVisible());
  },
};
