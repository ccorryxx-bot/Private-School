import type { BotCommand } from "../config";

export interface InlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
}

export interface SendOptions {
  buttons?: InlineButton[][];
}

export interface TgApi {
  sendMessage(chatId: number, text: string, opts?: SendOptions): Promise<void>;
  editMessageText(chatId: number, messageId: number, text: string): Promise<void>;
  answerCallbackQuery(callbackId: string, text?: string): Promise<void>;
  setWebhook(url: string, secretToken: string): Promise<void>;
  getWebhookUrl(): Promise<string>;
  setMyCommands(commands: readonly BotCommand[], chatId?: number): Promise<void>;
}

export class TgApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly description: string,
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
    const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!data.ok) throw new TgApiError(method, data.description ?? `http_${res.status}`);
    return data.result as T;
  }

  return {
    async sendMessage(chatId, text, opts) {
      await call("sendMessage", {
        chat_id: chatId,
        text,
        ...(opts?.buttons ? { reply_markup: { inline_keyboard: opts.buttons } } : {}),
      });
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
        allowed_updates: ["message", "callback_query"],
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
  };
}
