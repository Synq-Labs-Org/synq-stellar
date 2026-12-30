/** What happened before to an amount, drawn as the plain line ("Line 4"): scale always starts at 0. */
import type { CardOf } from "../../../lib/assistant.ts";
import { CardFrame, More } from "./Frame.tsx";
import {
  buildLineGeometry, formatCutAtoms, formatExactAtoms, formatFallBps, isLaterStretch, placeGutterLabels, type GutterLabel,
} from "./market-format.ts";
import "./market.css";

function dateClass(pct: number): string {
  if (pct < 16) return "sync-lb-date is-left";
  if (pct > 84) return "sync-lb-date is-right";
  return "sync-lb-date is-mid";
}

export function LookBackCard({ card }: { card: CardOf<"LOOK_BACK"> }) {
  const { asked, banner, worst, result, beside, costs, data, leftOut, graph, coin } = card.body;
  const laterWarnings = beside.filter(isLaterStretch);
  const otherBeside = beside.filter((line) => !isLaterStretch(line));

  if (graph === null) {
    return (
      <CardFrame card={card} foot={banner} className="sync-mkt-card">
        <div className="sync-lb">
          <p className="sync-lb-asked">{asked}</p>
          <div className="sync-lb-nogrp">
            <p className="sync-lb-worst">{worst}</p>
            <p className="sync-mkt-calm-line">{result}</p>
            <p className="sync-mkt-quiet">{data}</p>
          </div>
          {laterWarnings.map((line, i) => <p key={i} className="sync-lb-later">{line}</p>)}
          <More lines={[...otherBeside, costs, leftOut]} />
        </div>
      </CardFrame>
    );
  }

  const geo = buildLineGeometry(graph);
  const startText = formatExactAtoms(graph.start);
  const endText = formatCutAtoms(graph.end);
  const longAmount = startText.length > 9 || endText.length > 9;

  const rawGutter: GutterLabel[] = [
    { key: "start", text: startText, pct: geo.startLabelPct, strong: true },
    { key: "end", text: endText, pct: geo.endLabelPct, strong: true },
    { key: "zero", text: "0", pct: 100, strong: false },
  ];
  const gutter = placeGutterLabels(rawGutter, 18);

  const srSummary = [
    `From ${geo.startDate} to ${geo.endDate}.`,
    geo.highPoint && geo.lowPoint ? `Worst fall from ${geo.highPoint.fullDate} to ${geo.lowPoint.fullDate}.` : "Never below an earlier high.",
    geo.hasOneSource ? "Dashed stretches rest on one source only." : "",
    "Scale starts at 0.",
  ].filter(Boolean).join(" ");

  const allCoinFall = graph.allCoin
    ? (graph.allCoin.fallBps !== null ? formatFallBps(graph.allCoin.fallBps) : "Never below an earlier high")
    : null;

  return (
    <CardFrame card={card} foot={banner} className="sync-mkt-card">
      <div className="sync-lb">
        <p className="sync-lb-asked">{asked}</p>

        <div className="sync-lb-bighead">
          {graph.fall ? (
            <div className="sync-lb-fall-head">
              <strong className="sync-lb-big-num">{formatFallBps(graph.fall.bps)}</strong>
              <span className="sync-lb-fall-label">worst fall</span>
            </div>
          ) : (
            <p className="sync-lb-nofall">Never below an earlier high</p>
          )}
          <p className="sync-lb-ended">Ended at {endText}</p>
        </div>

        <div className="sync-lb-chart-wrap sync-lb-chart-layer" aria-hidden="true">
          {longAmount && (
            <div className="sync-lb-scale-note">
              <span>Start {startText}</span>
              <span>End {endText}</span>
              <span>Scale from 0</span>
            </div>
          )}
          <div className="sync-lb-chart-row">
            <div className="sync-lb-plot-col">
              <div className="sync-lb-plot">
                <svg className="sync-lb-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
                  <line className="sync-lb-floor" x1={geo.startX} y1={1000} x2={geo.endX} y2={1000} vectorEffect="non-scaling-stroke" />
                  <line className="sync-lb-ref" x1={geo.startX} y1={geo.refY} x2={geo.endX} y2={geo.refY} vectorEffect="non-scaling-stroke" />
                  {geo.segments.map((seg, i) => (
                    <path
                      key={i}
                      d={seg.d}
                      className={[
                        seg.isFall ? "sync-lb-fall" : "sync-lb-line",
                        seg.isOneSource && "sync-lb-one",
                      ].filter(Boolean).join(" ")}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </svg>

                {geo.highPoint && (
                  <span className="sync-lb-dot is-high" style={{ left: `${geo.highPoint.xPct}%`, top: `${geo.highPoint.yPct}%` }} />
                )}
                {geo.lowPoint && (
                  <span className="sync-lb-dot is-low" style={{ left: `${geo.lowPoint.xPct}%`, top: `${geo.lowPoint.yPct}%` }} />
                )}
                {geo.oneSourceLabel && (
                  <span className="sync-lb-one-tag" style={{ left: `${geo.oneSourceLabel.xPct}%`, top: `${geo.oneSourceLabel.yPct}%` }}>
                    one source
                  </span>
                )}
                {geo.highPoint && geo.lowPoint && (
                  <span
                    className="sync-lb-bracket"
                    style={{ left: `${geo.highPoint.xPct}%`, width: `${Math.max(0, geo.lowPoint.xPct - geo.highPoint.xPct)}%` }}
                  />
                )}
              </div>

              <div className="sync-lb-axis">
                <span className="sync-lb-date is-start">{geo.startDate}</span>
                {geo.highPoint && geo.lowPoint && (
                  Math.abs(geo.lowPoint.xPct - geo.highPoint.xPct) >= 18 && geo.highPoint.xPct >= 14 ? (
                    <>
                      <span className={dateClass(geo.highPoint.xPct)} style={{ left: `${geo.highPoint.xPct}%` }}>
                        {geo.highPoint.date}
                      </span>
                      <span className={dateClass(geo.lowPoint.xPct)} style={{ left: `${geo.lowPoint.xPct}%` }}>
                        {geo.lowPoint.date}
                      </span>
                    </>
                  ) : (
                    <span className="sync-lb-date is-pair">
                      {geo.highPoint.date} to {geo.lowPoint.date}
                    </span>
                  )
                )}
              </div>
            </div>

            {!longAmount && (
              <div className="sync-lb-gutter">
                {gutter.map((item) => (
                  <span
                    key={item.key}
                    className={["sync-lb-glabel", item.strong && "is-strong"].filter(Boolean).join(" ")}
                    style={{ top: `${item.topPct}%` }}
                  >
                    {item.text}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        <p className="sr-only">{srSummary}</p>

        <div className="sync-lb-vs">
          <p className="sync-lb-vs-row">
            <i className="sync-lb-swatch is-ref" aria-hidden="true" />
            <span>Leave it as it is</span>
            <strong className="sync-lb-vs-val">{startText}</strong>
          </p>
          {graph.allCoin && allCoinFall && (
            <p className="sync-lb-vs-row">
              <i className="sync-lb-swatch" aria-hidden="true" />
              <span>All in {coin}, worst fall</span>
              <strong className="sync-lb-vs-val">{allCoinFall}</strong>
            </p>
          )}
        </div>

        {laterWarnings.map((line, i) => <p key={i} className="sync-lb-later">{line}</p>)}

        <More lines={[worst, result, ...otherBeside, costs, data, leftOut]} />
      </div>
    </CardFrame>
  );
}
