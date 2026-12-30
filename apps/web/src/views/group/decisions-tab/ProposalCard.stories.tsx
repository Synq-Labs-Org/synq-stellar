import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { decodeParams, fromHex } from "../../../lib/asset-groups-params.ts";
import { ProposalCard } from "./ProposalCard.tsx";
import { BYTES, holders, LONG_NAME, names, NOW, terms } from "./story-data.ts";
import "../decisions-tab.css";

const decoded = (of: keyof typeof BYTES.rules) => decodeParams(fromHex(BYTES.rules[of].paramsXdr));
const meta = {
  title: "Decisions/Waiting for signatures",
  component: ProposalCard,
  args: {
    proposal: terms("lending30", [BYTES.other]), before: decoded("lending40"), first: false, params: decoded("lending30"), unreadable: false,
    me: BYTES.me, holders: holders(), nameOf: (id, address) => (id ? names(id) : address.slice(0, 6)),
    named: (address) => address, now: NOW, canSign: true, onSign: fn(), onStart: fn(), starting: false, block: null, startError: null,
  },
  parameters: { docs: { description: { component: "Rules that are not in force yet: what changes, who has signed, and the way to sign or to start them." } } },
  decorators: [width(640)],
} satisfies Meta<typeof ProposalCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WaitingForYou: Story = {};
export const YouSigned: Story = { args: { proposal: terms("lending30", [BYTES.me]), canSign: false } };
export const EveryoneSigned: Story = { args: { proposal: { ...terms("lending30"), outsideHolders: [] }, canSign: false } };
export const Starting: Story = { args: { proposal: terms("lending30"), canSign: false, starting: true } };
export const StartingFailed: Story = {
  args: { proposal: terms("lending30"), canSign: false, block: { problems: ["The network could not be asked, so nothing was activated."], retryable: true } },
};
/** Less at a time and much oftener: said as one line, and as more. */
export const ALimitAndItsPeriod: Story = {
  args: {
    before: { ...decoded("lending40"), periodSecs: 2_592_000n },
    params: { ...decoded("lending40"), assets: [{ ...decoded("lending40").assets[0], maxPeriodSpend: decoded("lending40").assets[0].maxPeriodSpend / 2n }, decoded("lending40").assets[1]] },
  },
};
export const ANewMemberAndNewWords: Story = {
  args: { before: decoded("lending40"), params: { ...decoded("lending40"), members: [...decoded("lending40").members, BYTES.third], termsHash: "ab".repeat(32) } },
};
export const SeveralChanges: Story = { args: { params: decoded("more"), proposal: terms("more", []) } };
/** Never made by this app or the server: what the card says if rules arrive that change what cannot change. */
export const CannotBeRight: Story = { args: { params: { ...decoded("lending30"), vault: decoded("lending30").authority } } };
export const SomethingElse: Story = { args: { params: { ...decoded("lending30"), members: [...decoded("lending30").members].reverse() } } };
export const FirstRules: Story = { args: { first: true, before: null, params: decoded("nothing"), proposal: terms("nothing", [BYTES.other]) } };
export const LeftOutHolder: Story = { args: { holders: holders([{}, { address: BYTES.third, userId: null }]) } };
/** Everyone listed has signed; a member the rules leave out still holds shares, and must sign too. */
export const LeftOutMemberHolds: Story = { args: { proposal: terms("lending30"), canSign: false, holders: holders([{}, { address: BYTES.third, userId: null, member: true }]) } };
/** The holder who is left out has signed, as the mandate says. */
export const LeftOutHolderSigned: Story = { args: { proposal: { ...terms("lending30"), outsideHolders: [{ address: BYTES.third, approved: true }] }, canSign: false, holders: holders([{}, { address: BYTES.third, userId: null, member: true }]) } };
export const LeftOutHolderMissing: Story = { args: { proposal: { ...terms("lending30"), outsideHolders: [{ address: BYTES.third, approved: false }] }, canSign: false, holders: holders([{}, { address: BYTES.third, userId: null, member: true }]) } };
export const HoldersNotRead: Story = { args: { proposal: { ...terms("lending30"), outsideHolders: null }, canSign: false, holders: null } };
/** The holders read is stale and empty, but the rules read lists a left-out holder who has not signed. */
export const OutsideHolderFromTermsOnly: Story = { args: { proposal: { ...terms("lending30"), outsideHolders: [{ address: BYTES.third, approved: false }] }, canSign: false, holders: { holders: [] } } };
export const Expired: Story = { args: { now: NOW + 30 * 86_400_000 } };
export const Unreadable: Story = { args: { params: null, unreadable: true } };
export const LongNames: Story = { args: { nameOf: () => LONG_NAME } };
export const SixteenMembers: Story = {
  args: {
    proposal: { ...terms("lending30"), members: Array.from({ length: 16 }, (_, i) => ({ address: `${BYTES.other.slice(0, 54)}${i}`, userId: null, approved: i % 3 === 0 })) },
    canSign: false,
  },
};
