/** D143 Support FAB helpers: quick chips, Terms copy, history cap. */

export interface SupportTurn {
  role: "user" | "assistant";
  content: string;
}

export const SUPPORT_GREETING =
  "Hi! Ask me about tokens, top-up or your shows. For payment problems I will point you to the admin.";

export const SUPPORT_CHIPS = [
  "My top-up is pending",
  "How do I unlock a show?",
  "Refund policy",
] as const;

export type SupportChip = (typeof SUPPORT_CHIPS)[number];

/**
 * D153: quick chips are deterministic auto-replies (owner) — tapping one
 * never calls the AI endpoint; only text typed in the input box goes to
 * the AI. Keep in sync with SUPPORT_AUTO_REPLIES in the Worker (it records
 * the same exchange for the admin Support tab).
 */
export const SUPPORT_CHIP_REPLIES: Record<SupportChip, string> = {
  "My top-up is pending":
    "An admin confirms manual top-ups (USDT BEP20, BTC, Wave) usually within 10 minutes. Please double-check the TxID/txn id you submitted is correct. If it is not confirmed within 10 minutes the request auto-cancels — submit again with the same TxID. Still stuck? Send /paysupport in the bot chat with your TxID.",
  "How do I unlock a show?":
    "Open a room and tap Watch For. If your balance covers the price, tokens are deducted once and the show unlocks instantly. You can rewatch it from My Shows during its viewing window. Want everything? The All-Access Pass unlocks paid-show rooms for 24 hours.",
  "Refund policy":
    "Unlocks are final once a show plays. If a paid show fails to deliver, send /paysupport in the bot chat and we will make it right. Stars payment problems are also handled through /paysupport. A manual top-up that is not confirmed within 10 minutes auto-cancels, so you can submit it again with the same TxID.",
};

/** Last 6 turns go to the Worker; older context is dropped client-side too. */
export function capSupportHistory(turns: SupportTurn[]): SupportTurn[] {
  return turns.slice(-6);
}

export interface TermsSection {
  title: string;
  body: string;
}

export const TERMS_SECTIONS: TermsSection[] = [
  { title: "18+ only", body: "This app is for adults. By using it you confirm you are 18 or older." },
  {
    title: "Tokens",
    body: "Tokens are digital credit for this app only. They unlock shows and app features; they are not money and cannot be cashed out.",
  },
  {
    title: "Top-up",
    body: "USDT (BEP20 network only), BTC and Wave Pay top-ups are confirmed by an admin, usually within 10 minutes. Send to the address shown, then submit your TxID. Wrong-network sends cannot be recovered. If a request is not confirmed in 10 minutes it auto-cancels — submit it again with the same TxID. Telegram Stars top-ups credit automatically.",
  },
  {
    title: "Unlocks & refunds",
    body: "An unlock is final once the show plays. If a paid show fails to deliver, contact support and we will make it right. Stars payment problems are handled through /paysupport in the bot.",
  },
  {
    title: "More live rooms",
    body: "More shows third-party live room previews. Fullscreen and sound are free. Boost pins a model to the top of the grid for 1 hour; boost does not pay the model.",
  },
  {
    title: "Support",
    body: "Chat here for quick answers any time. Support chats may be reviewed by an admin to help resolve your issue. For payment or account problems, send /paysupport in the bot chat and an admin will check. Never share your password or OTP — we will never ask for them.",
  },
];

/**
 * D144 keyboard-safe sheet sizing. Telegram Android keeps the layout
 * viewport full-height when the keyboard opens, so 100dvh alone leaves the
 * input under the keyboard. The visual viewport shrinks instead: size the
 * sheet to it and shift by its offset so header/input stay visible.
 */
export interface SupportViewport {
  height: number;
  offsetTop: number;
}

export function supportSheetViewport(
  vv: { height: number; offsetTop: number } | null | undefined,
  fallbackHeight: number,
): SupportViewport {
  if (!vv || !Number.isFinite(vv.height) || vv.height <= 0) {
    return { height: Math.max(0, fallbackHeight), offsetTop: 0 };
  }
  return {
    height: Math.min(vv.height, Math.max(fallbackHeight, vv.height)),
    offsetTop: Math.max(0, Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0),
  };
}
