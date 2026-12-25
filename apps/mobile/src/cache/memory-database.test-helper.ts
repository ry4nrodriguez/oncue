import { DatabaseSync } from "node:sqlite";
import type { Bind, Database } from "./cache";

/**
 * A real SQLite engine for tests: Node's built-in `node:sqlite`, in memory
 * unless given a file (a write-ahead log exists only beside a file), behind
 * the same four calls `expo-sqlite` answers on the phone. The native module
 * cannot load under Jest, so the engine differs but the SQL, the primary keys,
 * and the transactions are the ones the phone runs.
 */
export function memoryDatabase(path = ":memory:"): Database & { readonly raw: DatabaseSync } {
  const raw = new DatabaseSync(path);
  return {
    raw,
    execAsync: async (sql) => {
      raw.exec(sql);
    },
    runAsync: async (sql, ...params: Bind[]) => raw.prepare(sql).run(...params),
    getAllAsync: async <T>(sql: string, ...params: Bind[]) =>
      raw.prepare(sql).all(...params) as T[],
    getFirstAsync: async <T>(sql: string, ...params: Bind[]) =>
      (raw.prepare(sql).get(...params) as T | undefined) ?? null,
  };
}
