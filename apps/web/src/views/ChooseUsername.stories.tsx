import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { ChooseUsername } from "./ChooseUsername.tsx";

const SET = /\/v1\/me\/username$/;
const NAMES = /\/v1\/usernames\//;
const world = { replies: [ok(NAMES, { status: "AVAILABLE" }), ok(SET, { userId: ADA, username: "ada", displayName: "Ada Example", photo: null })] };

const meta = {
  title: "Sign-in and account/ChooseUsername",
  component: ChooseUsername,
  parameters: { world, docs: { description: { component: "For a member from before usernames. It can be put off and nothing waits for it." } } },
  decorators: [width(460)],
  args: { userId: ADA, onChosen: fn() },
} satisfies Meta<typeof ChooseUsername>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ClaimsAFreeUsername: Story = {
  name: "Claims a free username",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "ada");
    const go = canvas.getByRole("button", { name: "Choose this username" });
    await waitFor(() => expect(go).toBeEnabled(), { timeout: 3000 });
    await userEvent.click(go);
    await waitFor(() => expect(args.onChosen).toHaveBeenCalledWith("ada"));
  },
};
export const PutOff: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Not now" }));
    const open = canvas.getByRole("button", { name: "Choose a username" });
    await waitFor(() => expect(open).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(canvas.getByRole("textbox")).toHaveFocus());
  },
};
export const LostAtSignUp: Story = { args: { lost: "ada" } };
export const Refused: Story = {
  parameters: { world: { replies: [ok(NAMES, { status: "AVAILABLE" }), refused(SET, "USERNAME_WAIT", 409)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "ada");
    const go = canvas.getByRole("button", { name: "Choose this username" });
    await waitFor(() => expect(go).toBeEnabled(), { timeout: 3000 });
    await userEvent.click(go);
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
