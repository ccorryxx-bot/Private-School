/** Telegram user ids allowed to run admin commands and confirm payments. Not secrets. */
export const ADMIN_IDS: readonly number[] = [5887478855, 7699538187];

export interface BotCommand {
  command: string;
  description: string;
}

export const PUBLIC_COMMANDS: readonly BotCommand[] = [
  { command: "start", description: "Open Private School" },
  { command: "whoami", description: "Show your Telegram id" },
];

export const ADMIN_COMMANDS: readonly BotCommand[] = [
  { command: "admin", description: "Admin menu" },
  { command: "pending", description: "Pending payments" },
  { command: "confirm", description: "Confirm payment: /confirm <id>" },
  { command: "reject", description: "Reject payment: /reject <id>" },
  { command: "user", description: "User info: /user <tg_id>" },
  { command: "ban", description: "Ban user: /ban <tg_id>" },
  { command: "unban", description: "Unban user: /unban <tg_id>" },
  { command: "stats", description: "Counters" },
];

export function isAdmin(id: number | undefined): boolean {
  return id !== undefined && ADMIN_IDS.includes(id);
}
