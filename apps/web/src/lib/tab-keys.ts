/**
 * The keys of requests whose answer has not come, kept for the tab: a reload forgets the page but not these, so that
 * asking for the same thing again is the same request. A key goes once it is answered. Where the tab's storage cannot
 * be used they last as long as the page.
 */
export function tabKeys(name: string): Pick<Map<string, string>, "get" | "set" | "delete"> {
  const spare = new Map<string, string>();
  const read = (): Record<string, string> => {
    try {
      return { ...Object.fromEntries(spare), ...JSON.parse(sessionStorage.getItem(name) ?? "{}") as Record<string, string> };
    } catch {
      return Object.fromEntries(spare);
    }
  };
  const write = (all: Record<string, string>): void => {
    try {
      if (Object.keys(all).length) sessionStorage.setItem(name, JSON.stringify(all));
      else sessionStorage.removeItem(name);
    } catch {
      // The copy in memory still holds them.
    }
  };
  return {
    get: (request) => read()[request],
    set(request, key) {
      spare.set(request, key);
      write({ ...read(), [request]: key });
      return this as Map<string, string>;
    },
    delete(request) {
      const all = read();
      const had = request in all;
      delete all[request];
      spare.delete(request);
      write(all);
      return had;
    },
  };
}
