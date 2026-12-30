/** Line icons, drawn here so the app loads nothing from elsewhere. Always decorative: the text or label beside them carries the meaning. */
const PATHS = {
  right: "M2 8h11M8.5 3.5 13 8l-4.5 4.5",
  left: "M14 8H3M7.5 3.5 3 8l4.5 4.5",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5 14 14",
  down: "M8 2v11M3.5 8.5 8 13l4.5-4.5",
  up: "M8 14V3M3.5 7.5 8 3l4.5 4.5",
  chevron: "M4 6l4 4 4-4",
  plus: "M8 2.5v11M2.5 8h11",
  people: "M6 2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM1.5 14c0-2.8 2-4.5 4.5-4.5s4.5 1.7 4.5 4.5M11 3a2.5 2.5 0 0 1 0 4.5M12.5 9.8c1.3.7 2 2.2 2 4.2",
  cross: "M4 4l8 8M12 4l-8 8",
  check: "M3 8.5 6.5 12 13 4.5",
  alert: "M8 2.5 14.5 13.5h-13zM8 6.5v3M8 11.5v.01",
  wallet: "M2 4.5h12v9H2zM2 4.5 11 2v2.5M10.5 9H14",
  business: "M3 14V2.5h7V14M10 6.5h3V14M1.5 14h13M5.5 5h2M5.5 8h2M5.5 11h2",
  key: "M10.5 2a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM8 8l-6 6M4 12l2 2",
  copy: "M6 6h8v8H6zM10 6V2H2v8h4",
  refresh: "M13 8a5 5 0 1 1-1.5-3.5M12 1.5V5H8.5",
  swap: "M3 5.5h9M9.5 2.5l3 3-3 3M13 10.5H4M6.5 7.5l-3 3 3 3",
  save: "M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10",
  link: "M7 9a2.6 2.6 0 0 0 3.9.3l1.8-1.8A2.6 2.6 0 0 0 9 3.8l-1 1M9 7a2.6 2.6 0 0 0-3.9-.3L3.3 8.5A2.6 2.6 0 0 0 7 12.2l1-1",
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d={PATHS[name]} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A colour and initial for a person or group. The name itself is always written beside it. */
export function Avatar({ name, seed = name, size = 32, square = false, hue }: { name: string; seed?: string; size?: number; square?: boolean; hue?: number | undefined }) {
  let hash = 0x811c9dc5;
  for (const c of seed) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  const initial = (/[\p{L}\p{N}]/u.exec(name)?.[0] ?? "?").toUpperCase();
  return <span className={square ? "avatar square" : "avatar"} data-hue={hue ?? ((hash ^ (hash >>> 11) ^ (hash >>> 21)) >>> 0) % 3} data-initial={initial} aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }} />;
}
