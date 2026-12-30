import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { EVERYTHING, never, ok, refused, stream } from "../.storybook/example.ts";
import { view } from "../.storybook/frames.tsx";
import { emptyPeople, somePeople } from "../.storybook/people.ts";
import { session } from "../.storybook/signin.ts";
import type { World } from "../.storybook/world.ts";
import { App } from "./App.tsx";
import { OPEN } from "./views/closing/made-up.ts";

/** Signed in, with the lists the frame reads; every other service says it is not here. */
const signedIn = (hash = "#/", people = somePeople): World => ({ hash, replies: [
  ok(/\/v1\/me\/closing$/, OPEN),
  ok(/\/v1\/auth\/session$/, session),
  ok(/\/v1\/groups$/, { groups: [] }),
  ok(/\/v1\/people$/, people),
  stream(/\/stream$/),
  refused(EVERYTHING),
] });

const meta = {
  title: "App/App",
  component: App,
  parameters: { ...view(signedIn(), 800), docs: { description: { component: "The whole app: signing in, the frame and the address bar's routes. Use the stories of one view to look at one screen." } } },
} satisfies Meta<typeof App>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensSignedInWithTheAccountMenu: Story = {
  name: "Opens signed in with the account menu",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("button", { name: "You, your account" })).toBeVisible()); },
};
export const NothingYet: Story = { parameters: { world: signedIn("#/", emptyPeople) } };
export const SignedOut: Story = { parameters: { world: { replies: [refused(/\/v1\/auth\/session$/, "UNAUTHENTICATED", 401), ok(/\/v1\/auth\/options$/, { email: true, wallet: true }), refused(EVERYTHING)] } } };
export const Checking: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const ServerNotReached: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
