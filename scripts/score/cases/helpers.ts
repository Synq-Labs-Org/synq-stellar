import type { FactRef, MessageRef, PassageRef } from "../../../packages/assistant/src/shapes/index.ts";
import type { PretendContext } from "../types.ts";

export const fact = (ctx: PretendContext, needle: string | RegExp): FactRef =>
  (ctx.allRefs.factsByWhat(needle)[0]?.slot ?? `f_${ctx.salt}_b`) as FactRef;

export const msg = (ctx: PretendContext, needle: string | RegExp): MessageRef =>
  (ctx.allRefs.messageByText(needle)?.ref ?? `c_${ctx.salt}_b`) as MessageRef;

export const help = (ctx: PretendContext, needle: string | RegExp): PassageRef =>
  (ctx.allRefs.passageByTitle(needle)?.ref ?? `h_${ctx.salt}_b`) as PassageRef;
