/**
 * Durable key/value store with the atomic `update` the SDK requires: one JSON file, replaced by rename.
 * ONE PROCESS ONLY. Two processes on one file would lose updates.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type Change<V, R> = { op: "noop"; result: R } | { op: "set"; value: V; result: R } | { op: "delete"; result: R };

// Stored values are untyped JSON; each reader knows the shape it wrote.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Stored = any;

export interface FileStore {
  get(key: string): Promise<Stored>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  update<R>(key: string, fn: (current: Stored) => Change<unknown, R>): Promise<R>;
}

export function fileStore(path: string): FileStore {
  const data: Record<string, unknown> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const flush = () => {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    const fd = openSync(tmp, "r");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, path);
  };
  const read = (key: string): Stored => (Object.hasOwn(data, key) ? structuredClone(data[key]) : null);
  return {
    async get(key) { return read(key); },
    async put(key, value) { data[key] = structuredClone(value); flush(); },
    async delete(key) { delete data[key]; flush(); },
    async update(key, fn) {
      const change = fn(read(key));
      if (change.op === "set") { data[key] = structuredClone(change.value); flush(); }
      if (change.op === "delete") { delete data[key]; flush(); }
      return change.result;
    },
  };
}
