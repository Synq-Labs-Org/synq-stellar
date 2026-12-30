/** Numbers an operator may change, as JSON in an environment variable that names only what differs from the defaults. */
import { Refusal } from "@sync-stellar/domain";

export function configured<T>(name: string, defaults: T, text: string | undefined = process.env[name]): T {
  if (!text) return defaults;
  const invalid = () => new Refusal("ENV_INVALID", { invalid: name });
  const merge = (base: unknown, over: unknown): unknown => {
    if (typeof base === "bigint") {
      if (typeof over === "string" ? /^[0-9]{1,19}$/.test(over) : Number.isSafeInteger(over) && (over as number) >= 0) return BigInt(over as string | number);
    } else if (typeof base === "number") {
      if (Number.isSafeInteger(over) && (over as number) >= 0) return over;
    } else if (over && typeof over === "object" && !Array.isArray(over)) {
      const out = { ...(base as Record<string, unknown>) };
      for (const [key, value] of Object.entries(over)) {
        if (!Object.hasOwn(out, key)) throw invalid();
        out[key] = merge(out[key], value);
      }
      return out;
    }
    throw invalid();
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid();
  }
  return merge(defaults, parsed) as T;
}
