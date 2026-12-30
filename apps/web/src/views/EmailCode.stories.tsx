import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { emailStarted, loginMethods, session } from "../../.storybook/signin.ts";
import { asked } from "../../.storybook/world.ts";
import { EmailCode } from "./EmailCode.tsx";

const START = /\/email\/start$/;
const VERIFY = /\/email\/verify$/;
const world = { replies: [ok(START, emailStarted), ok(VERIFY, { result: "SIGNED_IN", session }), ok(/\/me\/login-methods$/, loginMethods())] };

const meta = {
  title: "Sign-in and account/EmailCode",
  component: EmailCode,
  parameters: { world, docs: { description: { component:
    "An email address and then a six-digit code, for signing in, linking an address or confirming a change. It never says whether an address is known." } } },
  decorators: [width(420)],
  args: { purpose: "SIGN_IN", heading: "Continue with email", onResult: fn(), onCancel: fn() },
  argTypes: { purpose: { control: "inline-radio", options: ["SIGN_IN", "LINK", "CHANGE", "STEP_UP"] } },
} satisfies Meta<typeof EmailCode>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const send = async ({ canvas, userEvent }: Play) => {
  await userEvent.type(canvas.getByRole("textbox", { name: "Email address" }), "ada@example.com");
  await userEvent.click(canvas.getByRole("button", { name: "Send code" }));
  return canvas.findByRole("textbox", { name: "Six-digit code" });
};

export const Default: Story = {};
export const TakesAPastedCode: Story = {
  name: "Takes a pasted code",
  play: async (play) => {
    const code = await send(play);
    await expect(code).toHaveFocus();
    await play.userEvent.paste("12 34-56 and more");
    await expect(code).toHaveValue("123456");
    await play.userEvent.keyboard("{Enter}");
    await waitFor(() => expect(play.args.onResult).toHaveBeenCalled());
    await expect(asked.filter((a) => VERIFY.test(a.path))[0]!.body).toMatchObject({ code: "123456" });
  },
};
export const NotAnAddress: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "ada@");
    await userEvent.click(canvas.getByRole("button", { name: "Send code" }));
    await waitFor(() => expect(canvas.getByRole("alert")).toBeVisible());
    await expect(asked).toHaveLength(0);
  },
};
export const Sending: Story = {
  parameters: { world: { replies: [never(START)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "ada@example.com{Enter}");
    await expect(await canvas.findByRole("button", { name: "Sending code…" })).toBeDisabled();
  },
};
export const WrongCode: Story = {
  parameters: { world: { replies: [ok(START, emailStarted), refused(VERIFY, "CODE_INVALID", 401)] } },
  play: async (play) => {
    await send(play);
    await play.userEvent.keyboard("000000{Enter}");
    await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible());
    await expect(play.args.onResult).not.toHaveBeenCalled();
  },
};
export const TooManyAttempts: Story = {
  parameters: { world: { replies: [ok(START, emailStarted), refused(VERIFY, "RATE_LIMITED", 429)] } },
  play: async (play) => {
    await send(play);
    await play.userEvent.keyboard("000000{Enter}");
    await waitFor(async () => expect(await play.canvas.findByText(/Too many attempts/)).toBeVisible());
  },
};
export const CodeExpired: Story = {
  parameters: { world: { replies: [ok(START, { ...emailStarted, expiresInSeconds: 0, resendAfterSeconds: 0 })] } },
  play: async (play) => { await send(play); await waitFor(() => expect(play.canvas.getByText(/This code has expired/)).toBeVisible()); },
};
export const LockedAddress: Story = { args: { purpose: "LINK", lockedEmail: "ada@example.com", heading: "Add this address" } };
export const ConfirmingAChange: Story = { args: { purpose: "STEP_UP", step: { action: "CHANGE_EMAIL", email: "ada@example.com" } as never, heading: "Confirm it is you" } };
export const CodeNotSent: Story = {
  args: ConfirmingAChange.args!,
  parameters: { world: { replies: [ok(START, emailStarted), ok(/\/me\/login-methods$/, loginMethods({ stepUpCodeFailed: true }))] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Send code" }));
    await waitFor(async () => expect(await canvas.findByText(/The code could not be sent/)).toBeVisible());
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
