import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { alertBrowser, PUSH_ADDRESS } from "../../../.storybook/device.ts";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { asked, type Reply } from "../../../.storybook/world.ts";
import { AlertsPage } from "./AlertsPage.tsx";

const SETTINGS = /\/v1\/alerts$/;
const preferences = { money: true, votes: true, goals: true, messages: false };
const settings = (over: object = {}): Reply => ok(SETTINGS, { enabled: true, publicKey: "BAAA", preferences, endpoint: null, ...over });
const done: Reply = ok(/\/v1\/alerts\/(devices|preferences|test)$/, { ok: true });
const server = (...replies: Reply[]) => view({ replies: [...replies, done, settings()] });
const on = server(settings({ endpoint: PUSH_ADDRESS }));
/** What a device that already has alerts on looks like to the browser. */
const subscribed = () => alertBrowser({ permission: "granted", subscribed: true });

const meta = {
  title: "Safety/Alerts page",
  component: AlertsPage,
  parameters: { ...server(), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "The alerts page as it reads the server and this browser. The drawing alone is Safety/Alerts." } } },
  decorators: [page("account")],
  beforeEach: () => alertBrowser(),
} satisfies Meta<typeof AlertsPage>;

export default meta;
type Story = StoryObj<typeof meta>;
const says = (text: string): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(await canvas.findByText(text, { exact: false })).toBeVisible(); };
const sent = (path: string) => asked.filter((a) => a.method === "POST" && a.path === path);

export const Default: Story = {};
export const TurnsAlertsOn: Story = {
  name: "Turns alerts on for this device",
  parameters: server(
    [SETTINGS, () => Response.json({ enabled: true, publicKey: "BAAA", preferences, endpoint: sent("/v1/alerts/devices").length ? PUSH_ADDRESS : null })],
  ),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Turn on alerts" }));
    await expect(await canvas.findByText("On for this device.")).toBeVisible();
    await expect(sent("/v1/alerts/devices")[0]!.body).toMatchObject({ endpoint: PUSH_ADDRESS });
  },
};
export const Reading: Story = { parameters: server(never(SETTINGS)), play: says("Reading…") };
export const NotRead: Story = { parameters: server(refused(SETTINGS, "INTERNAL", 500)), play: says("Reading your alerts") };
export const WaitingForTheAnswer: Story = {
  beforeEach: () => alertBrowser({ answer: "waits" }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Turn on alerts" }));
    await expect(await canvas.findByRole("button", { name: "Waiting for your answer" })).toBeDisabled();
  },
};
export const SaidNo: Story = {
  beforeEach: () => alertBrowser({ answer: "denied" }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Turn on alerts" }));
    await expect(await canvas.findByText("Alerts are blocked.", { exact: false })).toBeVisible();
    await expect(sent("/v1/alerts/devices")).toHaveLength(0);
  },
};
export const Blocked: Story = { beforeEach: () => alertBrowser({ permission: "denied" }), play: says("Alerts are blocked.") };
export const DidNotTurnOn: Story = {
  beforeEach: () => alertBrowser({ fails: true }),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Turn on alerts" }));
    await expect(await canvas.findByRole("button", { name: "Try again" })).toBeVisible();
    await expect(canvas.getByText("Nothing changed.", { exact: false })).toBeVisible();
  },
};
export const On: Story = {
  parameters: on,
  beforeEach: subscribed,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("switch", { name: /Messages/ }));
    await waitFor(() => expect(sent("/v1/alerts/preferences")[0]?.body).toEqual({ ...preferences, messages: true }));
  },
};
export const SendsATest: Story = {
  name: "Sends a test",
  parameters: on,
  beforeEach: subscribed,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Send a test" }));
    await expect(await canvas.findByText("Sent. It can take a moment.")).toBeVisible();
  },
};
export const ChoiceNotSaved: Story = {
  parameters: server(refused(/\/v1\/alerts\/preferences$/, "INTERNAL", 500), settings({ endpoint: PUSH_ADDRESS })),
  beforeEach: subscribed,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("switch", { name: /Messages/ }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Saving");
  },
};
/** Safari on an iPhone has no push until Sync is on the home screen. */
export const BrowserWithoutAlerts: Story = { beforeEach: () => alertBrowser({ push: false }), play: says("add Sync to your home screen first") };
export const NotOnThisServer: Story = { parameters: server(settings({ enabled: false, publicKey: null })), play: says("does not send alerts") };
export const Offline: Story = { parameters: view({ offline: true, replies: [never(SETTINGS)] }), play: says("Reading…") };
export const OnPhone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
