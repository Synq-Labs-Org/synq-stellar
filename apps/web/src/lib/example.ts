/** Set only by the browser preview in test/preview: every money screen then says that nothing on it is real. */
let example = false;
export const isExample = (): boolean => example;
export function setExample(on: boolean): void {
  example = on;
}
