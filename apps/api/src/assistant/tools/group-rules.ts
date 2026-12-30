/**
 * The group's rules as its rules page reads them. Each rule says its own name, since a fact cannot say which rule it
 * is. The members' own words beside the rules are never passed on.
 */
import type { DraftRule, ToolInput } from "@sync-stellar/assistant/shapes";
import type { AssetTermsDto, Mandate } from "@sync-stellar/schemas";
import { dateWords } from "../options.ts";
import { amount, count, done, groupOf, must, recordLook, sentence, short, unknown, type About, type Ctx, type FactCoin, type Draft } from "./kit.ts";
import { coinService, kindOf } from "./group-money.ts";

type Label = "RULE_IN_FORCE" | "RULE_PROPOSED";
/** The first rule says whose rules these are and when they end; the words differ while they are only proposed. */
const HOLDS = "the group holds ";
const ENDS = "They end on ";
const PROPOSED_MARK = "Proposed, not yet signed: ";
/** One rule as a whole sentence. A proposed one says so in itself, since it is printed with no label. */
function asSentence(label: Label, text: string): string {
  if (label === "RULE_PROPOSED") return `${PROPOSED_MARK}${text.replace(`. ${ENDS}`, ". The rules would end on ").replace(new RegExp(`^${ENDS}`), "the rules would end on ")}.`;
  if (text.startsWith(HOLDS)) return `Your rules: ${text}.`;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}
/** One rule in our words, and which of the named rules it is. */
type Rule = readonly [DraftRule | null, string];

const pct = (bps: number): string => `${bps / 100}%`;
const span = (seconds: number): string => {
  if (seconds % 86_400 === 0 && seconds > 0) return seconds === 86_400 ? "1 day" : `${seconds / 86_400} days`;
  if (seconds % 3600 === 0 && seconds > 0) return seconds === 3600 ? "1 hour" : `${seconds / 3600} hours`;
  return `${seconds} seconds`;
};
const date = (at: Date): string => (Number.isNaN(at.getTime()) ? "a date that cannot be read" : dateWords(at));
const unix = (seconds: string): Date => new Date(Number(seconds) * 1000);

function coinRules(terms: AssetTermsDto): Rule[] {
  const coins: FactCoin[] = terms.mode === "USDC_ONLY" ? ["USDC"] : terms.mode === "XLM_ONLY" ? ["XLM"]
    : terms.mode === "EURC_ONLY" ? ["EURC"] : ["USDC", "XLM"];
  const rules: Rule[] = [[null, `${HOLDS}${coins.join(" and ")}. ${ENDS}${date(new Date(terms.expiresAt))}`]];
  for (const coin of coins) {
    const l = terms.limits[coin]!;
    rules.push(
      ["minLiquidBps", `at least ${pct(l.minLiquidBps)} of the ${coin} stays as cash`],
      ["maxActionAtoms", `the agent may move at most ${amount(l.maxActionAtoms, coin)} in one step`],
      ["maxTurnoverAtoms", `the agent may spend at most ${amount(l.maxPeriodSpendAtoms, coin)} in one period`],
      [null, `the agent's whole budget is ${amount(l.agentBudgetAtoms, coin)}`],
      [null, `one expense may be at most ${amount(l.expenseMaxOpAtoms, coin)}`],
      [null, `expenses in one period may be at most ${amount(l.expenseMaxPeriodAtoms, coin)}`],
    );
  }
  for (const p of terms.pools) rules.push(["maxPoolExposureBps", `at most ${pct(p.maxExposureBps)} of the ${p.asset} may be in lending pool ${short(p.pool)}`]);
  rules.push(
    [null, terms.expensePayee === null ? "no expenses may be paid" : `expenses may only be paid to ${short(terms.expensePayee)}`],
    ["turnoverPeriodSeconds", `one spending period is ${span(terms.periodSeconds)}`],
  );
  return rules;
}

function vaultRules(m: Mandate): Rule[] {
  const p = m.params;
  const rules: Rule[] = [
    ["minLiquidBps", `at least ${pct(p.minLiquidBps)} stays as cash`],
    ["maxActionAtoms", `the agent may move at most ${amount(p.maxAction, "USDC")} in one step`],
    ["maxTurnoverAtoms", `the agent may spend at most ${amount(p.maxPeriodSpend, "USDC")} in one period`],
    ["turnoverPeriodSeconds", `one spending period is ${span(Number(p.periodSecs))}`],
    [null, `the agent's whole budget is ${amount(p.agentBudget, "USDC")}`],
  ];
  for (const pool of p.pools) rules.push(["maxPoolExposureBps", `at most ${pct(pool.maxExposureBps)} may be in lending pool ${short(pool.pool)}`]);
  if (p.debt === null) rules.push(["borrowingAllowed", "borrowing is not allowed"]);
  else {
    rules.push(
      ["borrowingAllowed", "borrowing is allowed"],
      ["debtCapAtoms", p.debt.asset === p.asset ? `the group may owe at most ${amount(p.debt.maxDebt, "USDC")}` : "the debt limit is in another token"],
      ["minHealthBps", `the loan health must stay above ${pct(p.debt.minHealthBps)}`],
    );
  }
  rules.push(
    ["oracleMaxAgeSeconds", `a price older than ${span(Number(p.oracleMaxAge))} is not used`],
    ["oracleMaxDeviationBps", `prices further apart than ${pct(p.oracleMaxDevBps)} are not used`],
    ["maxExitDays", `the money must be able to come out within ${m.terms.maxExitDays} days`],
    ["horizonDays", `the rules plan for ${m.terms.horizonDays} days`],
  );
  const ends = `${ENDS}${date(unix(p.expiresAt))}`;
  return [[null, ends], ...rules];
}

const said = (ctx: Ctx, label: Label, rules: readonly Rule[], only: string | null, about: About): Draft[] => {
  const wanted = only === null ? rules : rules.filter(([name]) => name === only);
  return wanted.length ? wanted.map(([, text]) => sentence(ctx, label, asSentence(label, text), about)) : [unknown(ctx, label, about, "NOT_OFFERED")];
};

const NONE_IN_FORCE = "No rules are signed and in force.";
const NONE_PROPOSED = "No new rules are waiting.";

export async function groupRules(ctx: Ctx, input: ToolInput<"group_rules">) {
  const groupId = groupOf(ctx);
  const { part } = input;
  if (part === "DIFFERENCES") return done(ctx, { facts: [unknown(ctx, "RULE_PROPOSED", {}, "NOT_OFFERED")] });
  if (part === "ONE_RULE" && input.rule === "NONE") return done(ctx, { facts: [unknown(ctx, "RULE_IN_FORCE", {}, "NOT_OFFERED")] });
  const only = part === "ONE_RULE" ? input.rule : null;
  const inForce = part === "IN_FORCE" || part === "CHANGES" || part === "ONE_RULE";
  const proposed = part === "PROPOSED" || part === "CHANGES" || part === "ONE_RULE";
  const facts: Draft[] = [];

  if ((await kindOf(ctx)) === "COINS") {
    const terms = await must(ctx, () => coinService(ctx).terms(ctx.userId, groupId));
    const signed: About = { source: "SIGNED_RULES" };
    const waiting: About = { source: "RECORDS" };
    if (inForce) {
      if (!terms.active) facts.push(sentence(ctx, "RULE_IN_FORCE", NONE_IN_FORCE, signed));
      else {
        if (terms.active.paused) facts.push(sentence(ctx, "RULE_IN_FORCE", "The group is paused.", signed));
        if (terms.active.agentRevoked) facts.push(sentence(ctx, "RULE_IN_FORCE", "The agent is stopped.", signed));
        facts.push(...said(ctx, "RULE_IN_FORCE", coinRules(terms.active), only, signed));
      }
    }
    if (proposed) {
      if (terms.proposal) facts.push(...said(ctx, "RULE_PROPOSED", coinRules(terms.proposal), only, waiting));
      else if (part !== "ONE_RULE") facts.push(sentence(ctx, "RULE_PROPOSED", NONE_PROPOSED, waiting));
      if (only === null) recordLook(ctx, "GROUP_PROPOSED_RULES", "WHOLE", terms.proposal ? 1 : 0);
    }
    if (part === "WHO_SIGNED") {
      const of = terms.proposal ?? terms.active;
      if (!of) facts.push(sentence(ctx, "RULE_SIGNATURES", "There are no rules to sign.", signed));
      else {
        const which = terms.proposal ? "the proposed rules" : "the rules in force";
        const about: About = { source: terms.proposal ? "RECORDS" : "SIGNED_RULES" };
        facts.push(count(ctx, "RULE_SIGNATURES", of.members.filter((m) => m.approved).length, about));
        for (const m of of.members) {
          if (m.userId === null) continue;
          facts.push(sentence(ctx, "RULE_SIGNATURES", `{name} ${m.approved ? "has signed" : "has not signed"} ${which}.`, { ...about, person: ctx.turn.names.person(m.userId) }));
        }
      }
      recordLook(ctx, "GROUP_RULE_SIGNATURES", "WHOLE", of ? of.members.length : 0);
    }
    return done(ctx, { facts });
  }

  // Older groups: what Sync's records say of the rules, which is what their rules page shows.
  const about: About = { source: "RECORDS" };
  if (part === "WHO_SIGNED") {
    recordLook(ctx, "GROUP_RULE_SIGNATURES", "FAILED", 0);
    return done(ctx, { facts: [unknown(ctx, "RULE_SIGNATURES", about, "NOT_OFFERED")] });
  }
  const mandates = await must(ctx, () => ctx.deps.ports.mandate.list(ctx.userId, groupId));
  const latest = (states: readonly string[]) => mandates.filter((m) => states.includes(m.state)).sort((a, b) => b.version - a.version)[0];
  const active = latest(["ACTIVE", "PAUSED"]);
  const next = latest(["PROPOSED", "AWAITING_APPROVAL", "APPROVED"]);
  if (inForce) {
    if (!active) facts.push(sentence(ctx, "RULE_IN_FORCE", NONE_IN_FORCE, about));
    else {
      if (active.state === "PAUSED") facts.push(sentence(ctx, "RULE_IN_FORCE", "The rules are paused.", about));
      facts.push(...said(ctx, "RULE_IN_FORCE", vaultRules(active), only, about));
    }
  }
  if (proposed) {
    const hasProposal = Boolean(next && (!active || next.version > active.version));
    if (hasProposal) facts.push(...said(ctx, "RULE_PROPOSED", vaultRules(next!), only, about));
    else if (part !== "ONE_RULE") facts.push(sentence(ctx, "RULE_PROPOSED", NONE_PROPOSED, about));
    if (only === null) recordLook(ctx, "GROUP_PROPOSED_RULES", "WHOLE", hasProposal ? 1 : 0);
  }
  return done(ctx, { facts });
}
