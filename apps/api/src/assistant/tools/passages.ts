/** The help texts, as the tools see them. The texts are written and searched elsewhere. */
export interface Passages {
  find(topics: readonly string[]): { id: string; title: string; text: string }[];
  topics(): { id: string; title: string }[];
}
