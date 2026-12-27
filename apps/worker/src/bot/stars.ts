import type { Env } from "../env";
import { findStarOrder, settleStarOrder, TOPUP_EXPIRY_SEC } from "../lib/wallet";
import type { BotDeps } from "./multi";

export interface PreCheckoutQuery {
  id: string; from: { id: number }; currency: string; total_amount: number; invoice_payload: string;
}
export interface SuccessfulPayment {
  currency: string; total_amount: number; invoice_payload: string; telegram_payment_charge_id: string;
}

const orderId = (payload: string) => Number(/^star:(\d{1,12})$/.exec(payload)?.[1] ?? 0);

export async function handlePreCheckout(q: PreCheckoutQuery, env: Env, deps: BotDeps, now: number) {
  const o = await findStarOrder(env.DB, orderId(q.invoice_payload));
  const ok = !!o && o.status === "created" && o.tg_id === q.from.id && q.currency === "XTR" &&
    q.total_amount === o.stars && o.created_at > now - TOPUP_EXPIRY_SEC;
  await deps.api.answerPreCheckoutQuery(q.id, ok, ok ? undefined : "ထပ်မံကြိုးစားပါ");
}

export async function handleStarPaid(p: SuccessfulPayment, fromId: number, env: Env, deps: BotDeps, now: number) {
  const o = await findStarOrder(env.DB, orderId(p.invoice_payload));
  if (!o || o.tg_id !== fromId || p.currency !== "XTR" || p.total_amount !== o.stars) {
    console.error("star_payment_mismatch", p.telegram_payment_charge_id);
    return;
  }
  if (o.status === "paid") {
    // Same invoice paid twice: give the second charge back.
    if (o.charge_id !== p.telegram_payment_charge_id) {
      await deps.api.refundStarPayment(fromId, p.telegram_payment_charge_id);
    }
    return;
  }
  const settled = await settleStarOrder(env.DB, o, p.telegram_payment_charge_id, now);
  if (settled.firstBonusMmk > 0) {
    // Best effort (rule 18): the bonus is already credited either way.
    try {
      await deps.api.sendMessage(
        fromId,
        `🎁 First top-up bonus: +${Math.floor(settled.firstBonusMmk / 300)} Token added.`,
      );
    } catch {
      // user never started the main bot, or blocked it
    }
  }
}
