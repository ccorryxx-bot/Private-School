import { isAdmin, type BotCommand } from "../config";

/** Every message the main bot sends is non-forwardable and non-saveable (owner decision, D31). */
export const PROTECT_CONTENT = true;

export interface InlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}

export interface SendOptions {
  buttons?: InlineButton[][];
}

export interface TgApi {
  /** Returns the sent Telegram message_id (null when the API omits it). D132 records it for auto-delete. */
  sendMessage(chatId: number, text: string, opts?: SendOptions): Promise<number | null>;
  sendPhoto(chatId: number, photoUrl: string, caption: string, opts?: SendOptions): Promise<number | null>;
  /** D131: Telegram Rich Message (Bot API 10.1+ sendRichMessage, HTML mode). */
  sendRichMessage(chatId: number, html: string, opts?: SendOptions): Promise<number | null>;
  editMessageText(chatId: number, messageId: number, text: string): Promise<void>;
  answerCallbackQuery(callbackId: string, text?: string): Promise<void>;
  setWebhook(url: string, secretToken: string): Promise<void>;
  getWebhookUrl(): Promise<string>;
  setMyCommands(commands: readonly BotCommand[], chatId?: number): Promise<void>;
  getMe(): Promise<{ id: number; username: string }>;
  deleteMessage(chatId: number, messageId: number): Promise<void>;
  deleteWebhook(): Promise<void>;
  setChatMenuButton(url: string, text: string): Promise<void>;
  createStarsInvoice(title: string, description: string, payload: string, stars: number): Promise<string>;
  answerPreCheckoutQuery(id: string, ok: boolean, error?: string): Promise<void>;
  refundStarPayment(userId: number, chargeId: string): Promise<void>;
}

/** What the payment notice needs from a bot client. TgApi satisfies it, and so does the router relay. */
export type NoticeApi = Pick<TgApi, "sendMessage" | "editMessageText" | "answerCallbackQuery">;

export class TgApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly description: string,
    public readonly code: number = 0,
  ) {
    super(`${method}: ${description}`);
  }
}

/** Telegram Bot API client. The token is only used to build the URL and never appears in errors. */
export function createTgApi(token: string, doFetch: typeof fetch = fetch): TgApi {
  async function call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await doFetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
      ok: boolean;
      result?: T;
      description?: string;
      error_code?: number;
    };
    if (!data.ok) {
      throw new TgApiError(method, data.description ?? `http_${res.status}`, data.error_code ?? res.status);
    }
    return data.result as T;
  }

  return {
    async sendMessage(chatId, text, opts) {
      const sent = await call<{ message_id?: number }>("sendMessage", {
        chat_id: chatId,
        text,
        // Bot API protect_content: recipients cannot forward or save this message.
        // Main bot only: extra bots are never called (their owners manage them).
        // Admins are exempt so they can forward and screenshot (D40).
        protect_content: PROTECT_CONTENT && !isAdmin(chatId),
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
      });
      return sent?.message_id ?? null;
    },
    async sendPhoto(chatId, photoUrl, caption, opts) {
      const sent = await call<{ message_id?: number }>("sendPhoto", {
        chat_id: chatId,
        photo: photoUrl,
        caption,
        protect_content: PROTECT_CONTENT && !isAdmin(chatId),
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
      });
      return sent?.message_id ?? null;
    },
    async sendRichMessage(chatId, html, opts) {
      const sent = await call<{ message_id?: number }>("sendRichMessage", {
        chat_id: chatId,
        rich_message: { html },
        protect_content: PROTECT_CONTENT && !isAdmin(chatId),
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
      });
      return sent?.message_id ?? null;
    },
    async editMessageText(chatId, messageId, text) {
      await call("editMessageText", { chat_id: chatId, message_id: messageId, text });
    },
    async answerCallbackQuery(callbackId, text) {
      await call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) });
    },
    async setWebhook(url, secretToken) {
      await call("setWebhook", {
        url,
        secret_token: secretToken,
        allowed_updates: ["message", "callback_query", "pre_checkout_query"],
        max_connections: 40,
      });
    },
    async getWebhookUrl() {
      const info = await call<{ url?: string }>("getWebhookInfo", {});
      return info.url ?? "";
    },
    async setMyCommands(commands, chatId) {
      await call("setMyCommands", {
        commands,
        ...(chatId !== undefined ? { scope: { type: "chat", chat_id: chatId } } : {}),
      });
    },
    async getMe() {
      const me = await call<{ id: number; username?: string }>("getMe", {});
      return { id: me.id, username: me.username ?? "" };
    },
    async deleteMessage(chatId, messageId) {
      await call("deleteMessage", { chat_id: chatId, message_id: messageId });
    },
    createStarsInvoice: (title, description, payload, stars) =>
      call<string>("createInvoiceLink", {
        title, description, payload, currency: "XTR", prices: [{ label: title, amount: stars }],
      }),
    async answerPreCheckoutQuery(id, ok, error) {
      await call("answerPreCheckoutQuery", { pre_checkout_query_id: id, ok, ...(error ? { error_message: error } : {}) });
    },
    async refundStarPayment(userId, chargeId) {
      await call("refundStarPayment", { user_id: userId, telegram_payment_charge_id: chargeId });
    },
    async deleteWebhook() {
      await call("deleteWebhook", { drop_pending_updates: false });
    },
    async setChatMenuButton(url, text) {
      await call("setChatMenuButton", { menu_button: { type: "web_app", text, web_app: { url } } });
    },
  };
}

const RELAY_TIMEOUT_MS = 8000;

/**
 * Client for the SHARED admin bot that never holds its token. Calls go over the `ROUTER` service binding to
 * admin-router `POST /relay/ps`; the router owns the token and calls Telegram, then passes Telegram's answer
 * back, so errors look like the real API's. `secret` is ROUTER_HANDLER_SECRET (the router's SECRET_PS).
 * A 404 (wrong or unset secret, relay not deployed) surfaces as TgApiError `relay_http_404`.
 */
export function createRouterRelayApi(router: Pick<Fetcher, "fetch">, secret: string): NoticeApi {
  async function call(method: string, params: Record<string, unknown>): Promise<void> {
    // The host is ignored by a service binding; the path is what the router matches.
    const res = await router.fetch("https://admin-router/relay/ps", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-relay-secret": secret },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    type RelayAnswer = { ok?: boolean; description?: string; error_code?: number };
    // Not JSON (e.g. the router's plain-text 404) becomes null.
    const data: RelayAnswer | null = await res.json().then(
      (v) => v as RelayAnswer,
      () => null,
    );
    if (!res.ok || data?.ok !== true) {
      throw new TgApiError(method, data?.description ?? `relay_http_${res.status}`, data?.error_code ?? res.status);
    }
  }

  return {
    async sendMessage(chatId, text, opts) {
      await call("sendMessage", {
        chat_id: chatId,
        text,
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
      });
      return null; // relay does not pass the sent message_id back
    },
    async editMessageText(chatId, messageId, text) {
      await call("editMessageText", { chat_id: chatId, message_id: messageId, text });
    },
    async answerCallbackQuery(callbackId, text) {
      await call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text } : {}) });
    },
  };
}
