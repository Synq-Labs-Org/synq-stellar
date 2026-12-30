/** The design's small line marks. Decorative: words are always beside them. */
const PATHS = {
  back: "M13 8H3M7.5 3.5 3 8l4.5 4.5", right: "M6 3.5 10.5 8 6 12.5", down: "M8 3v10M3.5 8.5 8 13l4.5-4.5", up: "M8 13V3M3.5 7.5 8 3l4.5 4.5",
  swap: "M3 5.5h9L9.5 3M13 10.5H4L6.5 13", lend: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5M8 5v3l2 1.5", check: "M3 8.5 6.5 12 13 4.5",
  eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
  warn: "M8 2.5 14.5 13.5h-13zM8 6.5v3M8 11.5h.01",
} as const;
export type GlyphName = keyof typeof PATHS;

export function Glyph({ name, size = 16, width = 1.5 }: { name: GlyphName; size?: number; width?: number }) {
  return (
    <svg className="pv-glyph" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d={PATHS[name]} fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
