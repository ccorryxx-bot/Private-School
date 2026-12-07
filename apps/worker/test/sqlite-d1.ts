import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const MIGRATIONS_DIR = join(import.meta.dirname, "../../../db/migrations");

type SqlValue = string | number | null;

/**
 * D1-shaped wrapper over an in-memory SQLite database that runs the real migration files,
 * so tests exercise the actual SQL (constraints, partial unique index, RETURNING, upserts).
 */
export class SqliteD1 {
  readonly raw = new DatabaseSync(":memory:");

  constructor() {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const f of files) this.raw.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  }

  prepare(sql: string) {
    const stmt = this.raw.prepare(sql);
    const bound = (args: SqlValue[]) => ({
      first: async <T>(): Promise<T | null> => (stmt.get(...args) ?? null) as T | null,
      all: async <T>(): Promise<{ results: T[] }> => ({ results: stmt.all(...args) as T[] }),
      run: async () => {
        const r = stmt.run(...args);
        return { success: true, meta: { changes: Number(r.changes) } };
      },
    });
    // Like D1, a statement can run with or without bind().
    return { ...bound([]), bind: (...args: SqlValue[]) => bound(args) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  row<T = Record<string, unknown>>(sql: string, ...args: SqlValue[]): T | null {
    return (this.raw.prepare(sql).get(...args) ?? null) as T | null;
  }
}
