/** The stand-ins (a passkey that signs nothing, answers that no server gave) work inside the component book only. */
export function onlyInTheBook(what: string): void {
  if (!import.meta.env.STORYBOOK && !("__vitest_browser__" in globalThis)) {
    throw new Error(`${what} is made up and works only in the component book.`);
  }
}
