import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { never, ok, RAVI, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { emptyPeople, peopleLive } from "../../.storybook/people.ts";
import { request as made } from "../../.storybook/requests.ts";
import { gone, personFilled, REF, request } from "../../test/draft-fixtures.ts";
import { AskForMoney } from "./AskForMoney.tsx";

const DRAFT = /\/assistant\/drafts\//;
const CREATE = /\/payment-requests$/;
const create = ok(CREATE, made({ direction: "OUTGOING" }));
const fromCard = (draft: Parameters<typeof ok>[1] | null, reply = ok(DRAFT, draft)) =>
  ({ world: { hash: `#/wallet/ask?draft=${REF}`, replies: [reply, create] } });

const meta = {
  title: "Wallet and payments/Ask for money",
  component: AskForMoney,
  args: { people: peopleLive() },
  argTypes: { people: { control: false } },
  parameters: { ...view({ hash: "#/wallet/ask", replies: [create] }, 760), docs: { story: { inline: false, iframeHeight: 760 }, description: { component:
    "Asking a contact for money, on a page of its own, so that a card can open it filled. Asking moves no money." } } },
} satisfies Meta<typeof AskForMoney>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FilledFromACard: Story = { parameters: fromCard(request(personFilled(RAVI, "ravi"))) };
export const NobodyFilled: Story = { parameters: fromCard(request({ filled: false, why: "NOT_NAMED", sentence: "No @username is written. Choose the person." })) };
/* A reference of its own: a read that never ends stays joined by anybody asking for the same one. */
export const ReadingTheCard: Story = { parameters: { world: { hash: `#/wallet/ask?draft=${uuid("1")}`, replies: [never(DRAFT), create] } } };
export const CardHasEnded: Story = { parameters: fromCard(gone("REQUEST", null, "This has run out. Ask again.", "ENDED")) };
export const CardCannotBeRead: Story = { parameters: fromCard(null, refused(DRAFT, "INTERNAL", 500)) };
export const Sent: Story = {
  parameters: fromCard(request(personFilled(RAVI, "ravi"))),
  play: async ({ canvas, userEvent }) => {
    await canvas.findByDisplayValue("12");
    await userEvent.click(canvas.getByRole("button", { name: "Send request" }));
    await expect(await canvas.findByText("Request sent. Asking moves no money.")).toBeVisible();
  },
};
export const NoContacts: Story = { args: { people: peopleLive(emptyPeople) } };
export const ReadingContacts: Story = { args: { people: peopleLive(null, { loading: true }) } };
export const Phone: Story = { ...FilledFromACard, globals: { viewport: { value: "phone", isRotated: false } } };
