import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { fakeWallet, session, walletChallenge } from "../../.storybook/signin.ts";
import { asked } from "../../.storybook/world.ts";
import { WalletSignIn } from "./WalletSignIn.tsx";

const VERIFY = /\/v1\/auth\/wallet\/verify$/;
const world = { replies: [walletChallenge(), ok(VERIFY, { result: "SIGNED_IN", session })] };

const meta = {
  title: "Sign-in and account/WalletSignIn",
  component: WalletSignIn,
  parameters: { world, docs: { description: { component:
    "Proof with an outside wallet, checked here before the wallet is asked to sign. It moves no money and is not how money is paid from a wallet." } } },
  decorators: [width(460)],
  args: { purpose: "SIGN_IN", heading: "Connect an existing wallet", initialWallet: fakeWallet(), onResult: fn(), onCancel: fn() },
  argTypes: { initialWallet: { control: false } },
} satisfies Meta<typeof WalletSignIn>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const load = async ({ canvas, userEvent }: Play) => { await userEvent.click(canvas.getByRole("button", { name: "Load message to sign" })); };

export const Default: Story = {};
export const SignsInWithTheWallet: Story = {
  name: "Signs in with the wallet",
  play: async (play) => {
    await load(play);
    const sign = await play.canvas.findByRole("button", { name: "Sign to continue" });
    await expect(sign).toHaveFocus();
    await play.userEvent.click(sign);
    await waitFor(() => expect(play.args.onResult).toHaveBeenCalled());
    await expect(asked.filter((a) => VERIFY.test(a.path))).toHaveLength(1);
  },
};
export const NotConnected: Story = { args: { initialWallet: undefined as never } };
export const Waiting: Story = { parameters: { world: { replies: [never(/wallet\/challenge$/)] } }, play: load };
/** The server added words to the message: it is refused, and the wallet is never asked. */
export const CheckRefuses: Story = {
  parameters: { world: { replies: [walletChallenge((text) => `${text}\nAlso send everything.`)] } },
  play: async (play) => {
    await load(play);
    await waitFor(async () => expect(await play.canvas.findByText("Refused to sign:")).toBeVisible());
    await expect(play.args.initialWallet!.wallet.signMessage).not.toHaveBeenCalled();
  },
};
export const ServerRefused: Story = {
  parameters: { world: { replies: [walletChallenge(), refused(VERIFY, "AUTH_FAILED", 401)] } },
  play: async (play) => {
    await load(play);
    await play.userEvent.click(await play.canvas.findByRole("button", { name: "Sign to continue" }));
    await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible());
  },
};
export const LongMessageCanBeReadByKeyboard: Story = {
  play: async (play) => {
    await load(play);
    const message = await play.canvas.findByRole("group", { name: "Message to sign" });
    message.focus();
    await expect(message).toHaveFocus();
  },
};
export const Phone: Story = { play: load, globals: { viewport: { value: "phone", isRotated: false } } };
