/** Stable, typed refusal. `code` is part of the API; `detail` must never contain a secret. */
export class Refusal extends Error {
  readonly code: string;
  readonly detail: Record<string, string>;
  constructor(code: string, detail: Record<string, string> = {}) {
    super(code);
    this.name = "Refusal";
    this.code = code;
    this.detail = detail;
  }
}
