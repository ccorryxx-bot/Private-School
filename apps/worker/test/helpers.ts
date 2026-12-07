import { createHmac } from "node:crypto";
import type { BotCommand } from "../src/config";
import type { SendOptions, TgApi } from "../src/bot/tg-api";
import type { Env } from "../src/env";
import { SqliteD1 } from "./sqlite-d1";

export { SqliteD1 };

export const BOT_TOKEN = "123456:TEST-bot-token";
export const SESSION_SECRET = "test-session-secret-at-least-32-characters-long";
export const ADMIN_A = 5887478855;
export const ADMIN_B = 7699538187;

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

export function makeEnv(db: SqliteD1, overrides: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    BOT_TOKEN,
    ALLOWED_ORIGIN: "https://app.example.test",
    INIT_DATA_MAX_AGE_SEC: "3600",
    ...overrides,
  };
}

/** Records every Telegram call instead of hitting the network. */
export class FakeTgApi implements TgApi {
  sent: { chatId: number; text: string; opts?: SendOptions }[] = [];
  edits: { chatId: number; messageId: number; text: string }[] = [];
  answers: { id: string; text?: string }[] = [];
  webhookCalls: { url: string; secret: string }[] = [];
  commandCalls: { chatId?: number; commands: readonly BotCommand[] }[] = [];
  currentWebhook = "";
  failCommandsFor = new Set<number>();
  blockedUsers = new Set<number>();

  async sendMessage(chatId: number, text: string, opts?: SendOptions) {
    if (this.blockedUsers.has(chatId)) throw new Error("blocked");
    this.sent.push({ chatId, text, opts });
  }
  async editMessageText(chatId: number, messageId: number, text: string) {
    this.edits.push({ chatId, messageId, text });
  }
  async answerCallbackQuery(id: string, text?: string) {
    this.answers.push({ id, text });
  }
  async setWebhook(url: string, secret: string) {
    this.webhookCalls.push({ url, secret });
    this.currentWebhook = url;
  }
  async getWebhookUrl() {
    return this.currentWebhook;
  }
  async setMyCommands(commands: readonly BotCommand[], chatId?: number) {
    if (chatId !== undefined && this.failCommandsFor.has(chatId)) throw new Error("chat not found");
    this.commandCalls.push({ chatId, commands });
  }
}
