import { createHmac } from "node:crypto";
import type { Env } from "../src/env";

export const BOT_TOKEN = "123456:TEST-bot-token";
export const SESSION_SECRET = "test-session-secret-at-least-32-characters-long";

/** Builds a correctly signed initData string using Node's crypto (independent of the Worker code). */
export function buildInitData(
  fields: Record<string, string>,
  botToken: string = BOT_TOKEN,
): string {
  const check = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  const params = new URLSearchParams(fields);
  params.set("hash", hash);
  return params.toString();
}

export function userFields(
  id: number,
  authDate: number,
  username = "tester",
): Record<string, string> {
  return {
    auth_date: String(authDate),
    query_id: "AAH-test",
    user: JSON.stringify({ id, username, first_name: "T", language_code: "my" }),
  };
}

interface FakeUser {
  tg_id: number;
  username: string | null;
  first_seen_at: number;
  age_confirmed_at: number | null;
  is_banned: number;
}

/** Minimal in-memory stand-in for the three D1 statements Phase 1 uses. */
export class FakeD1 {
  users = new Map<number, FakeUser>();

  prepare(sql: string) {
    const db = this;
    return {
      bind(...args: unknown[]) {
        return {
          async first<T>(): Promise<T | null> {
            if (sql.includes("INSERT INTO users")) {
              const [id, username, now] = args as [number, string | null, number];
              const existing = db.users.get(id);
              if (existing) existing.username = username;
              else
                db.users.set(id, {
                  tg_id: id,
                  username,
                  first_seen_at: now,
                  age_confirmed_at: null,
                  is_banned: 0,
                });
              return (db.users.get(id) ?? null) as T | null;
            }
            if (sql.includes("FROM users WHERE tg_id")) {
              return (db.users.get(args[0] as number) ?? null) as T | null;
            }
            throw new Error(`FakeD1: unsupported first() for: ${sql}`);
          },
          async run() {
            if (sql.includes("UPDATE users SET age_confirmed_at")) {
              const [now, id] = args as [number, number];
              const u = db.users.get(id);
              if (u && u.age_confirmed_at === null) u.age_confirmed_at = now;
              return { success: true };
            }
            throw new Error(`FakeD1: unsupported run() for: ${sql}`);
          },
        };
      },
    };
  }
}

export function makeEnv(db: FakeD1, overrides: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    BOT_TOKEN,
    SESSION_SECRET,
    ALLOWED_ORIGIN: "https://app.example.test",
    INIT_DATA_MAX_AGE_SEC: "3600",
    ...overrides,
  };
}
