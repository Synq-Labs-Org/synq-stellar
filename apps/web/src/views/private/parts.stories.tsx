import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { useRef, useState } from "react";
import { ok, refused } from "../../../.storybook/example.ts";
import { money } from "../../../.storybook/money.ts";
import { peopleLive } from "../../../.storybook/people.ts";
import { view } from "../../../.storybook/frames.tsx";
import { EXAMPLE_PERSON, exampleAction, exampleOn, exampleSnapshots, examplePrivate, exampleWith } from "../../lib/private/examples.ts";
import { Orb } from "../../ui/Orb.tsx";
import { PrivateContext } from "./context.ts";
import { Home } from "./Home.tsx";
import { PrivateHost } from "./Host.tsx";
import { Lens } from "./Lens.tsx";
import { More } from "./More.tsx";
import { Off } from "./Off.tsx";
import { PayChoice } from "./PayChoice.tsx";
import { Failed } from "./moves/Failed.tsx";
import { Forget } from "./moves/Forget.tsx";
import { History, Received } from "./moves/History.tsx";
import { Pay } from "./moves/Pay.tsx";
import { PutIn } from "./moves/PutIn.tsx";
import { Restore } from "./moves/Restore.tsx";
import { TakeOut } from "./moves/TakeOut.tsx";
import { TurnOn } from "./moves/TurnOn.tsx";
import { Underway } from "./moves/Underway.tsx";
import { Words } from "./moves/Words.tsx";
import { Amount, CoinPick } from "./parts/Amount.tsx";
import { Note, Press, Rows, Steps, Tick, Who } from "./parts/Bits.tsx";
import { Check, questions } from "./parts/Check.tsx";
import { Core } from "./parts/Core.tsx";
import { CoinOf, Figure } from "./parts/Figure.tsx";
import { Glyph } from "./parts/Glyph.tsx";
import { Move, Sees } from "./parts/Move.tsx";
import { Orbit } from "./parts/Orbit.tsx";
import { WordList } from "./parts/WordList.tsx";
import { MADE_UP_WORDS } from "./story-kit.ts";
import { Wallet } from "../Wallet.tsx";
import "./private.css";

const wallet = examplePrivate(exampleOn);
const people = peopleLive();
const end = { art: <Orb look="halo" size={90} />, name: "Your account", sub: "Public", dir: "in", seen: "anyone" } as const;

/** The small parts of a panel, together. */
function Parts() {
  const [asset, setAsset] = useState<1 | 2>(1);
  const [text, setText] = useState("25");
  const words = useRef<readonly string[]>(MADE_UP_WORDS);
  const [ask] = useState(questions);
  const [chosen, setChosen] = useState<(number | undefined)[]>([]);
  return (
    <div className="pv" data-view="alone" style={{ minHeight: 0, padding: 20, maxWidth: 420, display: "flex", flexDirection: "column", gap: 16 }}>
      <CoinPick value={asset} onChange={setAsset} />
      <Amount value={text} onChange={setText} asset={asset} note="240 private" />
      <Figure atoms={null} asset={1} coin={20} />
      <p><CoinOf asset={2} size={20} /> <Glyph name="eye" /></p>
      <Rows items={[["From", "Private money"], ["Fee", "None"]]} />
      <Who rows={[["Anyone", "That the pool was used. Not who or how much."]]} />
      <Note>With few people using it, someone may guess.</Note>
      <Note warn>Putting in first is public.</Note>
      <Steps names={["Making the proof", "Sending", "Sent"]} at={1} />
      <Tick />
      <Press>Next</Press><Press kind="ghost">Back</Press><Press kind="plain">Close</Press><Press disabled>Next</Press>
      <Sees>Anyone can see this.</Sees>
      <Sees onOpen={fn()}>Outsiders don't see who or how much.</Sees>
      <WordList words={words} />
      <Check words={words} ask={ask} chosen={chosen} onChoose={(n, place) => setChosen((c) => Object.assign([...c], { [n]: place }))} />
    </div>
  );
}

const groups = [ok(/\/v1\/groups$/, { groups: [] }), refused(/\/asset-vault\/balances$/)];
const meta = {
  title: "Wallet and payments/Private money parts",
  component: Parts,
  subcomponents: {
    Amount, CoinPick, Note, Press, Rows, Steps, Tick, Who, Check, Core, CoinOf, Figure, Glyph, Move, Sees, Orbit, WordList, Home, PrivateHost, Lens, More, Off, PayChoice,
    Failed, Forget, History, Received, Pay, PutIn, Restore, TakeOut, TurnOn, Underway, Words,
  },
  parameters: { ...view({ replies: [...groups, ...money()] }, 800), docs: { story: { inline: false, iframeHeight: 800 }, description: { component:
    "The parts the Private page is made of. New moves are built from these; they are not used elsewhere. All data is made up." } } },
} satisfies Meta<typeof Parts>;

export default meta;
type Story = StoryObj<typeof meta>;

const stage = (children: React.ReactNode, at = "move") => <div className="pv" data-view={at}>{children}</div>;

export const Default: Story = {};
export const TheOrb: Story = { render: () => stage(<Core status="ON" balances={exampleOn.balances} />, "home") };
export const TheOrbLoading: Story = { render: () => stage(<Core status="LOADING" balances={[]} />, "home") };
export const APublicMove: Story = { render: () => stage(<Move end={end} title="Put in" line="From your account." />) };
export const AHiddenMoveAtWork: Story = { render: () => stage(<Move busy end={{ ...end, dir: "out", seen: "hidden" }} title="Keep this open" />) };
export const AroundTheOrb: Story = {
  render: () => stage(<Orbit places={[{ slot: 1, href: "#/wallet/private/put-in", name: "Your account", sub: "Public", art: <Orb look="halo" size={80} /> }]}
    acts={[{ href: "#/wallet/private/put-in", label: "Put in", glyph: "down", first: true }]} />, "home"),
};
export const HomeAlone: Story = { render: () => stage(<Home wallet={wallet} people={people} />, "home") };
export const NotYetPayable: Story = { render: () => stage(<Home wallet={examplePrivate({ ...exampleOn, receivingKey: "DIFFERENT" })} people={people} />, "home") };
export const MoreSheet: Story = { render: () => <More onClose={fn()} /> };
export const OffAlone: Story = { render: () => stage(<Off />, "off") };
export const TheSwitch: Story = { render: () => <PrivateContext.Provider value={wallet}><Lens on="wallet" /> <PayChoice userId={EXAMPLE_PERSON} /></PrivateContext.Provider> };
export const SwitchInWallet: Story = { render: () => <PrivateContext.Provider value={wallet}><div className="shell book-page" data-tab="wallet"><main><Wallet /></main></div></PrivateContext.Provider> };
export const NoSwitchWhereAbsent: Story = { render: () => <PrivateContext.Provider value={examplePrivate(exampleSnapshots.absent)}><Lens on="wallet" /><PayChoice userId={EXAMPLE_PERSON} /></PrivateContext.Provider> };
export const AskedForOnceAbsent: Story = {
  parameters: { world: { replies: [refused(/\/v1\/private\/config$/, "ROUTE_NOT_FOUND", 404)] } },
  render: () => <PrivateHost userId="example" onChange={fn()} />,
};
export const FailedAlone: Story = { render: () => stage(<Failed error={{ code: "SIGN_REFUSED" }} onFix={fn()} onClose={fn()} />, "alone") };
export const UnderwayAlone: Story = {
  render: () => stage(<Underway wallet={wallet} action={exampleAction("pay", "MERGING")} end={end} who="Ben" done={{ title: "Sent", line: "Done." }} onClose={fn()} />),
};
export const PayAlone: Story = {
  parameters: { world: { replies: [ok(/receiving-key$/, {}), ...groups, ...money()] } },
  render: () => stage(<Pay wallet={wallet} people={people} personId={null} />, "alone"),
};
export const PutInAlone: Story = { render: () => stage(<PutIn wallet={wallet} atoms={null} />) };
export const TakeOutAlone: Story = { render: () => stage(<TakeOut wallet={wallet} />) };
export const TurnOnAlone: Story = { render: () => stage(<TurnOn wallet={examplePrivate(exampleSnapshots.off)} />, "alone") };
export const RestoreAlone: Story = { render: () => stage(<Restore wallet={wallet} />, "alone") };
export const WordsAlone: Story = { render: () => stage(<Words wallet={wallet} />, "alone") };
export const ForgetAlone: Story = { render: () => stage(<Forget wallet={wallet} />, "alone") };
export const HistoryAlone: Story = { render: () => stage(<History wallet={wallet} people={people} />, "alone") };
export const ReceivedGone: Story = { render: () => stage(<Received wallet={wallet} people={people} id="note:99" />) };
export const PutInFailed: Story = { render: () => stage(<PutIn wallet={examplePrivate(exampleWith("putIn", "FAILED", "NO_ACCOUNT"))} atoms={null} />) };
