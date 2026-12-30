/** One's own private history as a file, made on this device. */
import { useContext, useState } from "react";
import { between } from "../../lib/private/proofs.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { PrivateContext } from "../private/context.ts";
import { Rows, Status, Toggle } from "../split/parts.tsx";
import { saveFile } from "./ProofSheet.tsx";
import "./proof.css";

export type Format = "csv" | "json";
export type ExportStage = "ready" | "making" | "failed" | "saved";

export const seconds = (day: string, end = false): number | undefined => {
  const at = Date.parse(`${day}T${end ? "23:59:59" : "00:00:00"}`);
  return Number.isNaN(at) ? undefined : Math.floor(at / 1000);
};

export function ExportView({ from, to, count, undated, format, stage, file, onFrom, onTo, onFormat, onMake, onDone }: {
  from: string; to: string; count: number; undated: number; format: Format; stage: ExportStage; file: string;
  onFrom: (v: string) => void; onTo: (v: string) => void; onFormat: (v: Format) => void; onMake: () => void; onDone: () => void;
}) {
  if (stage === "saved") {
    return <div className="split-stack"><Status tone="good">Saved: {file}. Keep it somewhere safe.</Status><button type="button" className="pill pill-pri" onClick={onDone}>Done</button></div>;
  }
  return (
    <form className="split-stack" onSubmit={(e) => { e.preventDefault(); if (stage !== "making" && count) onMake(); }}>
      <div className="proof-dates">
        <label className="split-field">From<input type="date" value={from} onChange={(e) => onFrom(e.target.value)} /></label>
        <label className="split-field">To<input type="date" value={to} onChange={(e) => onTo(e.target.value)} /></label>
      </div>
      <Toggle label="File" value={format} options={[["csv", "Spreadsheet (CSV)"], ["json", "JSON"]]} onChange={onFormat} />
      <Rows items={[["Payments", String(count)], ...(undated ? [["With no date kept", String(undated)] as const] : [])]} />
      <p className="split-fine">Each line this device can open can be checked. The file can't show that no line is missing. It holds what you paid and to whom: keep it private.</p>
      {stage === "making" && <Status>Making the file on this device.</Status>}
      {stage === "failed" && <Status tone="warn">The file wasn't made. Nothing left this device.</Status>}
      <button type="submit" className="pill pill-pri" disabled={stage === "making" || !count}>{stage === "failed" ? "Try again" : "Make the file"}</button>
    </form>
  );
}

export function ExportSheet({ nameOf, onClose }: { nameOf: (id: string) => string | undefined; onClose: () => void }) {
  const wallet = useContext(PrivateContext);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [format, setFormat] = useState<Format>("csv");
  const [stage, setStage] = useState<ExportStage>("ready");
  const [file, setFile] = useState("");
  const span = { from: seconds(from), to: seconds(to, true) };
  const lines = between(wallet?.snapshot.history ?? [], span);
  const make = async () => {
    setStage("making");
    const made = await wallet?.client?.exportHistory(nameOf, span);
    if (!made) return setStage("failed");
    const name = `sync-history-${new Date().toISOString().slice(0, 10)}.${format}`;
    saveFile(name, made[format], format === "csv" ? "text/csv" : "application/json");
    setFile(name);
    setStage("saved");
  };
  return (
    <Sheet title="Export history" onClose={onClose}>
      <ExportView from={from} to={to} count={lines.length} undated={lines.filter((l) => l.at === null).length} format={format} stage={stage} file={file}
        onFrom={(v) => { setFrom(v); setStage("ready"); }} onTo={(v) => { setTo(v); setStage("ready"); }} onFormat={(v) => { setFormat(v); setStage("ready"); }}
        onMake={() => void make()} onDone={onClose} />
    </Sheet>
  );
}
