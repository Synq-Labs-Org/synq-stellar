/**
 * One answer of Sync's, as the server showed it. Everything is text: no markup, no address of the model's, no picture
 * from elsewhere, and nothing that signs, sends or approves. Each figure carries one always-visible line directly under
 * its sentence with what it is, where it was read, and when; tags stay for messages, wishes and help.
 */
import { useState } from "react";
import { CLOSING, factInfoOf, type AnswerBlock, type AnswerSource, type FactInfo, type ReadAnswer } from "../../lib/assistant.ts";
import { dateTime, shortTime } from "../../lib/network.ts";
import { Icon } from "../../ui/icons.tsx";
import { Card } from "./cards/Card.tsx";
import { DraftCard } from "./DraftCard.tsx";
import { CLARIFY, READY_SENTENCES, screenLink } from "./words.ts";
import "../../styles/assistant.css";

type FactSource = Extract<AnswerSource, { kind: "FACT" }>;
type SentenceBlock = Extract<AnswerBlock, { kind: "SENTENCE" }>;

export function Answer({ answer, groupId, turnId = null, mine = false, live = false, onShowMessage }: {
  answer: ReadAnswer; groupId: string;
  /** The turn it is the answer of: what an option is pressed on. */
  turnId?: string | null;
  /** The reader asked the question: only then is a form offered to open. */
  mine?: boolean;
  /** The newest answer on the page: the last orb of its cards moves. */
  live?: boolean;
  onShowMessage: (messageId: string) => void;
}) {
  const clarify = CLARIFY[answer.ask];
  const read = answer.catchUp;
  const lastOrb = answer.blocks.findLastIndex((b) => b.kind === "CARD" && (b.card.type === "OPTIONS" || b.card.type === "COIN" || b.card.type === "POOL"));
  return (
    <div className="sync-answer">
      {read && (
        <p className="sync-note">
          {read.mostUnread && "Sync may not read most of these messages. "}
          Read {read.read} {read.read === 1 ? "message" : "messages"} from <Time at={read.from} /> to <Time at={read.to} />.
          {read.mayNotRead > 0 && <span className="sync-warn"> {read.mayNotRead} {read.mayNotRead === 1 ? "message" : "messages"} Sync may not read.</span>}
        </p>
      )}
      {answer.reason && (answer.blocks.length === 0 || answer.outcome === "CANNOT_ANSWER") && (
        <>
          <p className="sync-say">{READY_SENTENCES[answer.reason] ?? "I can't answer that safely."}</p>
          {answer.blocks.length > 0 && <p className="sync-note">Only these figures are shown.</p>}
        </>
      )}
      {answer.blocks.map((block, index) => {
        if (block.kind === "QUOTE") {
          return (
            <figure key={index} className="sync-quote">
              {block.text.trim() === ""
                ? <p className="sync-note">Too long to show here. Open the message.</p>
                : <blockquote dir="auto">{block.text}</blockquote>}
              <figcaption><span><bdi>{block.name}</bdi>, <Time at={block.at} /></span>
                <button type="button" className="link" onClick={() => onShowMessage(block.messageId)}>Show message</button></figcaption>
            </figure>
          );
        }
        if (block.kind === "DRAFT") return <DraftCard key={index} card={block.card} groupId={groupId} mine={mine} />;
        if (block.kind === "CARD") return <Card key={index} card={block.card} turnId={turnId} groupId={groupId} live={live && index === lastOrb} />;
        if (block.kind === "TEST_LINE") return <p key={index} className="sync-between">{block.words}</p>;
        if (block.kind === "HELP") {
          return (
            <section key={index} className="sync-help" aria-label={block.title}>
              <h4>{block.title}</h4>
              <p dir="auto">{block.text}</p>
            </section>
          );
        }
        return <Sentence key={index} block={block} onShowMessage={onShowMessage} />;
      })}
      {clarify && <p className="sync-say">{clarify}</p>}
      {answer.unknown.map((line) => <p key={line} className="sync-warn">{line}</p>)}
      {answer.searched.length > 0 && <p className="sync-note">Searched: {answer.searched.join(", ")}</p>}
      {answer.closing && <p className="sync-note">{CLOSING[answer.closing]}</p>}
      <Buttons answer={answer} groupId={groupId} onShowMessage={onShowMessage} />
    </div>
  );
}

const isUnknownState = (state: FactInfo["state"]): boolean => state !== "OK" && state !== "STALE" && state !== "UNFINISHED";
const capitalize = (text: string): string => (text ? text[0]!.toUpperCase() + text.slice(1) : text);

function Sentence({ block, onShowMessage }: { block: SentenceBlock; onShowMessage: (messageId: string) => void }) {
  const factSources = new Map<string, FactSource>();
  for (const s of block.sources) if (s.kind === "FACT") factSources.set(s.printed, s);
  const infoFor = (printed: string): FactInfo => factInfoOf(printed, factSources.get(printed));

  // One quiet line per distinct figure in the sentence, plus any FACT source cited without appearing inline.
  const seen = new Set<string>();
  const inline = new Set<string>();
  const lines: FactInfo[] = [];
  for (const part of block.parts) {
    if (part.kind !== "FACT") continue;
    inline.add(part.printed);
    if (!seen.has(part.printed)) {
      seen.add(part.printed);
      lines.push(infoFor(part.printed));
    }
  }
  for (const s of block.sources) {
    if (s.kind === "FACT" && !seen.has(s.printed)) {
      seen.add(s.printed);
      lines.push(infoFor(s.printed));
    }
  }

  const otherSources = block.sources.filter((s) => s.kind !== "FACT");
  const first = block.parts[0];
  const single = block.parts.length === 1 && first?.kind === "FACT" ? infoFor(first.printed) : null;
  const figureOnly = single !== null;
  const multi = lines.length > 1;

  return (
    <div className={figureOnly ? "sync-sentence is-figure-only" : "sync-sentence"}>
      {single ? (
        <FigureValue info={single} />
      ) : (
        <p className="sync-say" dir="auto">
          {block.parts.map((part, at) => {
            if (part.kind === "TEXT") return part.text;
            if (part.kind === "PERSON") return <bdi key={at}>{part.name}</bdi>;
            const info = infoFor(part.printed);
            if (info.state === "UNFINISHED" && info.pendingWords) {
              return <span key={at} className="sync-pending">{info.value} · {info.pendingWords}</span>;
            }
            if (info.state === "STALE") {
              return <span key={at} className="sync-stale"><b>{info.value}</b> <span className="sync-state-word">(old)</span></span>;
            }
            if (isUnknownState(info.state)) {
              return <span key={at} className="sync-state-warn">{info.value}</span>;
            }
            return <b key={at}>{info.value}</b>;
          })}
        </p>
      )}
      {lines.length > 0 && (
        <ul className="sync-fact-lines" aria-label="Where these figures came from">
          {lines.map((info) => {
            const showValue = multi || !inline.has(info.printed);
            return <FactLine key={info.printed} info={info} showValue={showValue} />;
          })}
        </ul>
      )}
      {otherSources.length > 0 && <Sources sources={otherSources} onShowMessage={onShowMessage} />}
    </div>
  );
}

/** A sentence that is only a figure: larger value, with unfinished/old/unknown warnings kept right next to it. */
function FigureValue({ info }: { info: FactInfo }) {
  if (info.state === "UNFINISHED" && info.pendingWords) {
    return (
      <div className="sync-figure-pending">
        <strong className="sync-pending-label">{capitalize(info.pendingWords)}</strong>
        <b className="sync-figure-big">{info.value}</b>
      </div>
    );
  }
  if (info.state === "STALE") {
    return <p className="sync-say sync-figure-big"><b>{info.value}</b> <span className="sync-state-word">(old)</span></p>;
  }
  if (isUnknownState(info.state)) {
    return <p className="sync-say sync-figure-big"><span className="sync-state-warn">{capitalize(info.value)}</span></p>;
  }
  return <p className="sync-say sync-figure-big"><b>{info.value}</b></p>;
}

/** Always-visible line under a sentence saying what a figure is, where it was read, and when. */
function FactLine({ info, showValue }: { info: FactInfo; showValue: boolean }) {
  const what = showValue ? info.what : capitalize(info.what);
  const when = info.at ? <Time at={info.at} /> : info.legacyWhen ? <>{info.legacyWhen}</> : null;
  const where = info.source ? (when ? <>{info.source}, {when}</> : <>{info.source}</>) : when;
  return (
    <li className="sync-fact-line">
      {showValue && <><b>{info.value}</b>{what && " · "}</>}
      {what}
      {where && <>{(showValue || what) && " · "}{where}</>}
      {info.state === "STALE" && <> (old)</>}
    </li>
  );
}

/** Always stands inside a line, so its first letter is a small one. */
const Time = ({ at }: { at: string }) => <time dateTime={at} title={dateTime(at)}>{shortTime(at).replace(/^Yesterday/, "yesterday")}</time>;

function Buttons({ answer, groupId, onShowMessage }: { answer: ReadAnswer; groupId: string; onShowMessage: (id: string) => void }) {
  const shown = answer.buttons.filter((b) => b.kind !== "DRAFT");
  if (shown.length === 0) return null;
  return (
    <div className="sync-row">
      {shown.map((button, index) => {
        if (button.kind === "SOURCE") return <button key={index} type="button" onClick={() => onShowMessage(button.messageId)}>Show message</button>;
        if (button.kind !== "SCREEN") return null;
        const { label, href } = screenLink(button.screen, groupId);
        return <a key={index} className="button sync-open" href={href}>{label}<Icon name="right" size={14} /></a>;
      })}
    </div>
  );
}

const tagOf = (source: Exclude<AnswerSource, { kind: "FACT" }>): string => {
  if (source.kind === "MESSAGE") return source.name;
  if (source.kind === "WISH") return "Wish";
  return "Help";
};

/** One small tag under a sentence for each message, wish or help passage it rests on; pressing it shows that thing. */
function Sources({ sources, onShowMessage }: { sources: readonly Exclude<AnswerSource, { kind: "FACT" }>[]; onShowMessage: (id: string) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const shown = open === null ? null : sources[open];
  return (
    <div className="sync-sources">
      {sources.map((source, index) => (
        <button key={index} type="button" className="sync-tag" aria-expanded={open === index} aria-label={`Source: ${tagOf(source)}`}
          onClick={() => setOpen(open === index ? null : index)}><span>{tagOf(source)}</span></button>
      ))}
      {shown && (
        <p className="sync-source">
          {shown.kind === "WISH" ? <><bdi>{shown.name}</bdi>'s own wish</>
            : shown.kind === "HELP" ? <>Sync's help: {shown.title}</>
              : <><bdi>{shown.name}</bdi>, <Time at={shown.at} /> <button type="button" className="link" onClick={() => onShowMessage(shown.messageId)}>Show message</button></>}
        </p>
      )}
    </div>
  );
}
