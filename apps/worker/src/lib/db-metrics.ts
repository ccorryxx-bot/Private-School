import type { Env } from "../env";

/**
 * Round-trip accounting for the D1 binding (D46). From Myanmar every D1 call is a
 * long trip to the database region, so the number of SEQUENTIAL round trips per
 * request is what a viewer feels. This counts them (a batch is one) and sums the
 * time spent waiting on them, so Server-Timing and the sampled log can show it.
 * It changes nothing about what runs.
 */
export interface DbMetrics {
  calls: number;
  ms: number;
}

// proxy -> the real statement, so batch() hands D1 the objects it expects
const realStatement = new WeakMap<object, D1PreparedStatement>();

function timed<T>(m: DbMetrics, run: () => Promise<T>): Promise<T> {
  const start = Date.now();
  m.calls += 1;
  return run().finally(() => {
    m.ms += Date.now() - start;
  });
}

function wrapStatement(stmt: D1PreparedStatement, m: DbMetrics): D1PreparedStatement {
  const proxy = new Proxy(stmt, {
    get(target, prop) {
      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (prop === "bind") {
        return (...args: unknown[]) => wrapStatement(target.bind(...args), m);
      }
      if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
        return (...args: unknown[]) =>
          timed(m, () => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  realStatement.set(proxy, stmt);
  return proxy;
}

export function instrumentDb(db: D1Database, m: DbMetrics): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      const value = (target as unknown as Record<string | symbol, unknown>)[prop];
      if (prop === "prepare") return (sql: string) => wrapStatement(target.prepare(sql), m);
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          timed(m, () => target.batch(statements.map((s) => realStatement.get(s) ?? s)));
      }
      if (prop === "exec") {
        return (sql: string) => timed(m, () => target.exec(sql));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** An env whose DB is counted; every other binding is the original (prototype delegation). */
export function withDbMetrics(env: Env, m: DbMetrics): Env {
  return Object.create(env, { DB: { value: instrumentDb(env.DB, m), enumerable: true } }) as Env;
}

/** /api/videos/test-0e737864/play -> /api/videos/:id/play (no ids or tokens in the label). */
export function routeLabel(method: string, pathname: string): string {
  return `${method} ${pathname.replace(/\/[^/]*\d[^/]*(?=\/|$)/g, "/:id")}`;
}

const SLOW_API_MS = 1500;
const API_LOG_SAMPLE = 0.05;

/** Server-Timing value for an API response: D1 round trips and time, and the whole handler. */
export function apiServerTiming(m: DbMetrics, totalMs: number): string {
  return `db;desc="${m.calls} trips";dur=${m.ms}, total;dur=${totalMs}`;
}

/**
 * One JSON log line for ~5% of API requests and every slow one (D46): the normalized
 * route, how many sequential D1 trips it made and how long they took, and which edge
 * colo / country served it. No ids, no tokens, no query string.
 */
export function logApiTiming(
  req: Request,
  pathname: string,
  status: number,
  m: DbMetrics,
  totalMs: number,
): void {
  if (totalMs < SLOW_API_MS && Math.random() >= API_LOG_SAMPLE) return;
  console.log(
    JSON.stringify({
      ev: "api",
      route: routeLabel(req.method, pathname),
      status,
      colo: req.cf?.colo,
      country: req.cf?.country,
      dbTrips: m.calls,
      dbMs: m.ms,
      totalMs,
    }),
  );
}
