/** The lines from the API. One line is waited for at a time; `stop` ends the process whenever it comes. */
import { parseShape, toCageSchema, type FromCage, type ToCage } from "@sync-stellar/assistant/shapes";
import { fail, send } from "./guard.ts";

export interface Channel {
  /** Says a frame, if one is given, and gives the API's next line. */
  next(frame?: FromCage): Promise<ToCage>;
}

export function openChannel(): Channel {
  let waiting: ((frame: ToCage) => void) | null = null;
  let buffer = "";

  const receive = (line: string): void => {
    let value: unknown = null;
    try { value = JSON.parse(line); } catch { /* not a frame */ }
    if (!parseShape(toCageSchema, value).ok) return fail("BAD_REPLY");
    // Taken as written, not as the schema rebuilt it: thinking and results go back exactly as they came.
    const frame = value as ToCage;
    if (frame.type === "stop") process.exit(0);
    const take = waiting;
    waiting = null;
    if (!take) return fail("BAD_REPLY");
    take(frame);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) receive(line);
  });
  // The API is gone.
  process.stdin.on("end", () => process.exit(0));

  return {
    next(frame) {
      const line = new Promise<ToCage>((resolve) => { waiting = resolve; });
      if (frame) send(frame);
      return line;
    },
  };
}
