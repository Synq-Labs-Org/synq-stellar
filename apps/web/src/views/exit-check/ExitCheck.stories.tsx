import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { useEffect, useRef, useState } from "react";
import { pageGeometry } from "../../lib/orbit.ts";
import { Orb } from "../../ui/Orb.tsx";
import { ExitOrbit, ExitPill, type ExitOrbitProps } from "./ExitCheck.tsx";
import { exitLayout } from "./layout.ts";
import { exitView } from "./model.ts";
import { at, input, viewOf } from "./story-data.ts";
import "../../styles/round.css";

/** The orbit as the room holds it: the size of the page, and the group's orb in the middle. */
function Scene(props: Omit<ExitOrbitProps, "layout">) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const read = () => setSize({ width: box.current!.clientWidth, height: box.current!.clientHeight });
    read();
    addEventListener("resize", read);
    return () => removeEventListener("resize", read);
  }, []);
  const layout = size && exitLayout(pageGeometry(size.width, size.height, 70, size.width <= 900));
  return (
    <div ref={box} style={{ position: "relative", height: "100vh", overflow: "hidden" }}>
      {layout && (
        <>
          <div style={{ position: "absolute", left: layout.center.x - layout.main / 2, top: layout.center.y - layout.main / 2 }} aria-hidden="true">
            <Orb look="violet" size={layout.main} />
          </div>
          <ExitOrbit {...props} layout={layout} />
        </>
      )}
    </div>
  );
}

const meta = {
  title: "Groups/Exit check",
  component: ExitOrbit,
  subcomponents: { ExitPill },
  args: { view: viewOf(), asking: false, askFailed: null, onAsk: fn(), onBack: fn(), layout: exitLayout(pageGeometry(1160, 900, 70, false)) },
  render: (args) => <Scene {...args} />,
  parameters: {
    layout: "fullscreen",
    docs: { story: { inline: false, iframeHeight: 844 }, description: { component: "The people of a group around its orb, after a rehearsal of everybody's way out. It signs and sends nothing." } },
  },
} satisfies Meta<typeof ExitOrbit>;

export default meta;
type Story = StoryObj<typeof meta>;

const body = () => within(document.body);
const of = (view: ExitOrbitProps["view"]): Story => ({ args: { view } });

export const Default: Story = {};
export const EveryoneCould: Story = {
  ...of(viewOf()),
  name: "Says everyone could leave and keeps each person in words",
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("heading", { name: "Everyone could leave" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: /^You Could leave/ })).toBeVisible();
  },
};
export const YouCouldnt = of(viewOf({ states: ["cant", "could", "could", "could"] }));
export const YouQueued = of(viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["WITHDRAWAL_QUEUED"], amounts: { usdcAtoms: "50000000", xlmAtoms: "0" } } }));
export const YouSeveralReasons = of(viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["POOL_CANNOT_PAY", "WITHDRAWAL_QUEUED"] } }));
export const YouWorthNothing = of(viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["WORTH_NOTHING"] } }));
export const OtherCouldnt = of(viewOf({ states: ["could", "could", "cant", "empty"] }));
export const OtherNotAContact = of(viewOf({ states: ["could", "could", "cant", "empty"] }, { chatOf: () => null }));
export const SeveralCouldnt = of(viewOf({ states: ["could", "cant", "cant", "could"] }));
export const SomeoneLeft = of(viewOf({ states: ["could", "could", "could"], left: ["cant"] }, {}, 3));
export const NotChecked = of(viewOf({ states: ["unknown", "unknown", "unknown", "unknown"], result: { failed: "NODE_UNAVAILABLE" } }));
export const OneNotChecked = of(viewOf({ states: ["could", "could", "unknown", "could"] }));
export const NewMember = of(viewOf({ states: ["could", "could", "could"] }, {}, 4));
export const Never = of(viewOf({ result: null }));
export const Old = of(viewOf({ result: { checkedAt: at(-2 * 24 * 60), old: true } }));
export const Empty = of(viewOf({ states: ["empty", "empty", "empty", "empty"] }));
// Run while everybody had nothing in, and money has come in since.
export const MoneyCameInAfter = of(viewOf({ states: ["empty", "empty", "empty", "empty"] }, { held: true }));
export const Checking = of(viewOf({}, {}, 4, { checking: true }));
export const AskedJustNow = of(viewOf({ result: { checkedAt: at(0) } }, {}, 4, { canAskAt: at(5) }));
export const Offline = of(viewOf({}, { offline: true }));
export const Unreadable = of(exitView(input(null, { unread: true }))!);
export const Reading = of(exitView(input(null))!);
export const Refused: Story = { args: { view: viewOf(), askFailed: "refused" } };
export const AnswerLost: Story = { args: { view: viewOf(), askFailed: "lost" } };
export const Asking: Story = { args: { view: viewOf(), asking: true } };
export const Sixteen = of(viewOf({ states: ["could", "could", "cant", "could", "unknown", ...Array.from({ length: 11 }, () => "could")] }, {}, 16));
export const SixMembers = of(viewOf({ states: ["could", "could", "could", "could", "could", "could"] }, {}, 6));

export const SheetMine: Story = {
  ...of(viewOf({ own: { warnings: ["ENTRY_ENDS_SOON"] } })),
  name: "Opens the reader's amounts",
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /^You Could leave/ }));
    await expect(body().getByText("You could take out 192 USDC and 480 XLM now")).toBeVisible();
    await expect(body().getByText("Not tried: signing with your passkey.")).toBeVisible();
  },
};
export const SheetNoPasskey: Story = {
  ...of(viewOf({ states: ["cant", "could", "could", "could"] })),
  name: "Offers no way to set up a passkey, and says so",
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "You Couldn’t" }));
    const dialog = body().getByRole("dialog");
    await expect(within(dialog).getByText(/needs a passkey that already works/)).toBeVisible();
    await expect(within(dialog).queryByRole("link")).toBeNull();
  },
};
export const SheetOther: Story = {
  ...of(viewOf({ states: ["could", "could", "cant", "empty"] })),
  name: "Shows nothing of another member but their state",
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Mei Couldn’t" }));
    const dialog = body().getByRole("dialog");
    await expect(within(dialog).getByText("Only Mei can see why.")).toBeVisible();
    await expect(within(dialog).getByRole("link", { name: "Message Mei" })).toHaveAttribute("href", expect.stringContaining("#/people/chat/"));
  },
};
export const EveryoneList: Story = {
  ...Sixteen,
  name: "Reaches all sixteen by keyboard",
  play: async ({ canvas }) => {
    (await canvas.findByRole("button", { name: /11 more/ })).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = body().getByRole("dialog", { name: "Everyone" });
    await expect(within(dialog).getAllByRole("button", { name: / (Could leave|Couldn’t|Not checked)/ })).toHaveLength(16);
  },
};
export const WaysFee: Story = {
  ...of(viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["FEE_OVER_CEILING"] } })),
  name: "Says what other ways there are when the fee is too high",
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Other ways out" }));
    await expect(body().getByRole("dialog", { name: "Other ways out" })).toBeVisible();
  },
};
export const WaysPayer: Story = { ...WaysFee, name: "Says to try later when Sync cannot pay", args: { view: viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["PAYER_UNAVAILABLE"] } }) } };
export const WaysRestore: Story = { ...WaysFee, name: "Says a part must be restored", args: { view: viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["ENTRY_ARCHIVED"] } }) } };
export const WaysWrongCode: Story = { ...WaysFee, name: "Offers no way round unknown code", args: { view: viewOf({ states: ["cant", "could", "could", "could"], own: { reasons: ["WRONG_CODE"] } }) } };

/** The one way in, on the map. */
export const Pill: Story = { render: () => <div style={{ display: "flex", justifyContent: "center", padding: 24 }}><ExitPill view={viewOf()} onOpen={fn()} /></div> };
export const PillWarn: Story = { render: () => <div style={{ display: "flex", justifyContent: "center", padding: 24 }}><ExitPill view={viewOf({ states: ["could", "could", "cant", "could"] })} onOpen={fn()} /></div> };
export const PillReading: Story = { render: () => <div style={{ display: "flex", justifyContent: "center", padding: 24 }}><ExitPill view={exitView(input(null))!} onOpen={fn()} /></div> };
