import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { view as world } from "../../../../.storybook/frames.tsx";
import { lost, refused } from "../../../../.storybook/example.ts";
import { prompts } from "../../../../.storybook/world.ts";
import { Signing } from "./Signing.tsx";
import { BYTES, GROUP, group, NOW, pausing, pin } from "./story-data.ts";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import "../decisions-tab.css";

const approval = {
  title: "Pause the group", intent: { kind: "PAUSE" as const }, where: { groupId: GROUP, group: group(), member: BYTES.me },
  facts: [["What happens", "Nothing new is added or risked. Members can still leave. Only new signed rules lift the pause."]] as const,
  prepare: (key: string) => assetApi("assetPause", { params: { id: GROUP }, body: {}, key }), onClose: fn(),
};

const meta = {
  title: "Decisions/Signing",
  component: Signing,
  args: { approval },
  beforeEach: pin,
  parameters: {
    ...world({ replies: pausing(), now: NOW }),
    docs: { description: { component: "The approval sheet with the question each action asks. The only way these pages sign." } },
  },
} satisfies Meta<typeof Signing>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The sheet stands on the page, not inside the story's box. */
const sheet = () => within(document.body);
const approve: NonNullable<Story["play"]> = async ({ userEvent }) => {
  await waitFor(() => expect(sheet().getByRole("button", { name: "Approve with passkey" })).toBeEnabled());
  await userEvent.click(sheet().getByRole("button", { name: "Approve with passkey" }));
};

export const Asking: Story = {};
export const Confirmed: Story = { play: approve };
export const Confirming: Story = { parameters: { world: { replies: pausing(undefined, "PENDING") } }, play: approve };
export const PasskeyCancelled: Story = { parameters: { world: { passkey: "cancelled" } }, play: approve };
export const PasskeyRefused: Story = {
  parameters: { world: { passkey: "refused" } },
  play: async (context) => {
    await approve(context);
    await expect(prompts).toHaveLength(1);
  },
};
export const ServerRefuses: Story = { parameters: { world: { replies: pausing(refused(/\/signature$/, "REQUEST_INVALID", 400)) } }, play: approve };
export const AnswerLost: Story = {
  parameters: { world: { replies: pausing(lost(/\/signature$/)) } },
  play: async (context) => {
    await approve(context);
    await expect(await sheet().findByText("We don't know yet")).toBeVisible();
  },
};
export const Offline: Story = { parameters: { world: { offline: true } } };
export const Nothing: Story = { args: { approval: null } };
