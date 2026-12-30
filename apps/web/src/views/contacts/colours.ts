/** A star's colour, the same for a person every time. All are pale enough for black initials on them. */
import { hash } from "./layout.ts";

const COLOURS = ["#9DBBFF", "#F3F5FF", "#FFE2A6", "#FFBE85", "#FFAAB4", "#AEEBDD", "#CFBBFF", "#BFD6FF"] as const;

export const colourOf = (id: string): string => COLOURS[hash(`colour:${id}`) % COLOURS.length]!;
export const rgb = (hex: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
