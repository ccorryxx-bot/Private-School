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
      _sql: sql,
      _stmt: stmt,
      _args: args,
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

  /** D1 batch semantics: all statements in ONE transaction — any failure rolls back all. */
  async batch(
    stmts: Array<{
      _sql: string;
      _stmt: ReturnType<DatabaseSync["prepare"]>;
      _args: SqlValue[];
    }>,
  ): Promise<Array<{ success: boolean; results: unknown[]; meta: { changes: number } }>> {
    this.raw.exec("BEGIN IMMEDIATE");
    const results: Array<{ success: boolean; results: unknown[]; meta: { changes: number } }> = [];
    try {
      for (const s of stmts) {
        if (/returning/i.test(s._sql) || /^\s*(select|with)\b/i.test(s._sql)) {
          results.push({ success: true, results: s._stmt.all(...s._args), meta: { changes: 0 } });
        } else {
          const r = s._stmt.run(...s._args);
          results.push({ success: true, results: [], meta: { changes: Number(r.changes) } });
        }
      }
      this.raw.exec("COMMIT");
    } catch (err) {
      this.raw.exec("ROLLBACK");
      throw err;
    }
    return results;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  row<T = Record<string, unknown>>(sql: string, ...args: SqlValue[]): T | null {
    return (this.raw.prepare(sql).get(...args) ?? null) as T | null;
  }

  all<T = Record<string, unknown>>(sql: string, ...args: SqlValue[]): T[] {
    return this.raw.prepare(sql).all(...args) as T[];
  }
}
