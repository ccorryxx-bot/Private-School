import { createHmac, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import type { BotCommand } from "../src/config";
import { TgApiError, type SendOptions, type TgApi } from "../src/bot/tg-api";
import type { BotDeps } from "../src/bot/multi";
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

/** Stand-in for Telegram's signing key. Tests verify against this public key through env.TG_PUBKEY. */
export const TG_KEYS = generateKeyPairSync("ed25519");
export const TG_PUBKEY_HEX = Buffer.from(
  (TG_KEYS.publicKey.export({ format: "jwk" }) as { x: string }).x,
  "base64url",
).toString("hex");

/** initData as Telegram signs it for third-party validation: Ed25519 over "<bot_id>:WebAppData\n" + fields. */
export function buildSignedInitData(
  fields: Record<string, string>,
  botId: number,
  keys = TG_KEYS,
  botToken?: string,
): string {
  const check =
    `${botId}:WebAppData\n` +
    Object.entries(fields)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  const signature = nodeSign(null, Buffer.from(check), keys.privateKey).toString("base64url");
  const withSig = { ...fields, signature };
  // Real initData also carries the token-based hash. Compute it when the main token is known.
  return botToken ? buildInitData(withSig, botToken) : new URLSearchParams({ ...withSig, hash: "f".repeat(64) }).toString();
}

/** In-memory R2 stand-in: put() accepts streams/bytes/strings like the real binding. */
export class FakeR2 {
  objects = new Map<string, Uint8Array>();

  async put(key: string, value: unknown): Promise<void> {
    if (typeof value === "string") {
      this.objects.set(key, new TextEncoder().encode(value));
      return;
    }
    if (value instanceof Uint8Array) {
      this.objects.set(key, new Uint8Array(value));
      return;
    }
    if (value instanceof ArrayBuffer) {
      this.objects.set(key, new Uint8Array(value));
      return;
    }
    if (value instanceof Blob) {
      this.objects.set(key, new Uint8Array(await value.arrayBuffer()));
      return;
    }
    const reader = (value as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if (chunk) chunks.push(new Uint8Array(chunk));
    }
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    this.objects.set(key, out);
  }

  async get(
    key: string,
    options?: { range?: { offset?: number; length?: number; suffix?: number } },
  ) {
    const body = this.objects.get(key);
    if (!body) return null;
    const copy = new Uint8Array(body);
    let slice: Uint8Array = copy;
    const range = options?.range;
    if (range) {
      if (range.suffix !== undefined) {
        slice = copy.subarray(Math.max(copy.byteLength - range.suffix, 0));
      } else {
        const offset = range.offset ?? 0;
        const end =
          range.length !== undefined
            ? Math.min(offset + range.length, copy.byteLength)
            : copy.byteLength;
        slice = copy.subarray(offset, end);
      }
    }
    const out = new Uint8Array(slice);
    return {
      size: out.byteLength,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(out);
          controller.close();
        },
      }),
      arrayBuffer: async () => out.buffer.slice(0) as ArrayBuffer,
      text: async () => new TextDecoder().decode(out),
    };
  }

  async head(key: string) {
    const body = this.objects.get(key);
    return body ? { size: body.byteLength } : null;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

export function makeEnv(db: SqliteD1, overrides: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    MEDIA: new FakeR2() as unknown as R2Bucket,
    TG_PUBKEY: TG_PUBKEY_HEX,
    BOT_TOKEN,
    ALLOWED_ORIGIN: "https://app.example.test",
    ...overrides,
  };
}

/** Records every Telegram call instead of hitting the network. */
export class FakeTgApi implements TgApi {
  checkouts: boolean[] = [];
  refunds: string[] = [];
  async createStarsInvoice(_t: string, _d: string, payload: string) { return `https://t.me/$${payload}`; }
  async answerPreCheckoutQuery(_id: string, ok: boolean) { this.checkouts.push(ok); }
  async refundStarPayment(_u: number, chargeId: string) { this.refunds.push(chargeId); }
  sent: { chatId: number; text: string; opts?: SendOptions; messageId?: number }[] = [];
  edits: { chatId: number; messageId: number; text: string }[] = [];
  answers: { id: string; text?: string }[] = [];
  webhookCalls: { url: string; secret: string }[] = [];
  commandCalls: { chatId?: number; commands: readonly BotCommand[] }[] = [];
  currentWebhook = "";
  failCommandsFor = new Set<number>();
  blockedUsers = new Set<number>();
  /** Identity returned by getMe. Set per fake bot. */
  me: { id: number; username: string } | null = null;
  deleted: { chatId: number; messageId: number }[] = [];
  menuButtons: { url: string; text: string }[] = [];
  webhooksDeleted = 0;
  failDelete = false;
  /** When set, sendMessage throws a Telegram error with this code (401 = revoked token). */
  sendFailsWithCode: number | null = null;

  async getMe() {
    if (!this.me) throw new TgApiError("getMe", "Unauthorized", 401);
    return this.me;
  }
  /** D132: per-chat deleteMessage failure injection. */
  deleteErrorFor = new Map<number, Error>();
  async deleteMessage(chatId: number, messageId: number) {
    const err = this.deleteErrorFor.get(chatId);
    if (err) throw err;
    if (this.failDelete) throw new Error("cannot delete");
    this.deleted.push({ chatId, messageId });
  }
  async deleteWebhook() {
    this.webhooksDeleted++;
    this.currentWebhook = "";
  }
  async setChatMenuButton(url: string, text: string) {
    this.menuButtons.push({ url, text });
  }
  /** D132: fake Telegram message ids, recorded on every send. */
  nextMessageId = 1000;
  async sendMessage(chatId: number, text: string, opts?: SendOptions) {
    if (this.sendFailsWithCode !== null) throw new TgApiError("sendMessage", "failed", this.sendFailsWithCode);
    if (this.blockedUsers.has(chatId)) throw new Error("blocked");
    const messageId = this.nextMessageId++;
    this.sent.push({ chatId, text, opts, messageId });
    return messageId;
  }
  rich: { chatId: number; html: string; opts?: SendOptions; messageId?: number }[] = [];
  /** When set, sendRichMessage throws this (TgApiError = definitive rejection). */
  richFailsWith: Error | null = null;
  async sendRichMessage(chatId: number, html: string, opts?: SendOptions) {
    if (this.richFailsWith) throw this.richFailsWith;
    if (this.blockedUsers.has(chatId)) throw new Error("blocked");
    const messageId = this.nextMessageId++;
    this.rich.push({ chatId, html, opts, messageId });
    return messageId;
  }
  photos: { chatId: number; photoUrl: string; caption: string; opts?: SendOptions; messageId?: number }[] = [];
  async sendPhoto(chatId: number, photoUrl: string, caption: string, opts?: SendOptions) {
    if (this.blockedUsers.has(chatId)) throw new Error("blocked");
    const messageId = this.nextMessageId++;
    this.photos.push({ chatId, photoUrl, caption, opts, messageId });
    return messageId;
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

/** Deps for the Worker. Extra bots have no API client: they are ids only. */
export function makeDeps(api: FakeTgApi, routerApi: FakeTgApi | null = null): BotDeps {
  return { api, routerApi };
}
