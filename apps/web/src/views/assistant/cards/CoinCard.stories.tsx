import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { CoinCard, UnknownCoinCard } from "./CoinCard.tsx";
import { SentenceWithAddresses, WholeAddress } from "./market-copy.tsx";
import {
  coinMismatch, coinNotChecked, coinNotSame, coinPaste, coinPriceUnknown, coinSame, coinUsdc, coinXlmNone,
  unknownCoinNoAddress, unknownCoinWithAddress,
} from "./market-fixtures.ts";

const meta = {
  title: "Sync/Assistant/Coin card",
  component: CoinCard,
  subcomponents: { UnknownCoinCard, WholeAddress, SentenceWithAddresses },
  args: { card: coinUsdc, live: true },
  argTypes: { card: { control: false } },
  decorators: [width(820)],
} satisfies Meta<typeof CoinCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultDesktop: Story = {};
export const Phone: Story = {
  decorators: [width(390)],
  parameters: { viewport: { defaultViewport: "phone" } },
};
export const Narrow320: Story = {
  decorators: [width(320)],
};
export const ReducedMotion: Story = {
  globals: { motion: "on" },
};
export const OlderCardStillOrb: Story = {
  args: { live: false },
};
export const PriceNotKnown: Story = {
  args: { card: coinPriceUnknown },
};
export const XlmNoIssuer: Story = {
  args: { card: coinXlmNone },
};
export const IssuerSame: Story = {
  args: { card: coinSame },
};
export const IssuerMismatch: Story = {
  args: { card: coinMismatch },
};
export const IssuerNotSame: Story = {
  args: { card: coinNotSame },
};
export const IssuerPaste: Story = {
  args: { card: coinPaste },
};
export const IssuerNotChecked: Story = {
  args: { card: coinNotChecked },
};
export const UnknownWithAddress: Story = {
  render: () => <UnknownCoinCard card={unknownCoinWithAddress} />,
};
export const UnknownWithAddressPhone: Story = {
  render: () => <UnknownCoinCard card={unknownCoinWithAddress} />,
  decorators: [width(390)],
  parameters: { viewport: { defaultViewport: "phone" } },
};
export const UnknownNoAddress: Story = {
  render: () => <UnknownCoinCard card={unknownCoinNoAddress} />,
};
