/**
 * D100 Off Show profile actions (option A): First Access and Love Note.
 * Offline Tip reuses POST /api/tip with a profileId. Every debit goes
 * through lib/wallet.ts (rule 10) and writes its ledger row.
 */

import type { Env } from "../env";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { debitTokens, getBalance } from "../lib/wallet";
import { normalizeCommentBody } from "./comments";

export const FIRST_ACCESS_TOKENS = 10;
export const LOVE_NOTE_TOKENS = 5;
export const LOVE_NOTE_MAX_LEN = 200;

async function requireProfile(env: Env, raw: unknown): Promise<{ id: string; name: string }> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) {
    throw new HttpError(400, "bad_profile");
  }
  const profile = await env.DB.prepare("SELECT id, name FROM profiles WHERE id = ?1")
    .bind(raw)
    .first<{ id: string; name: string }>();
  if (!profile) throw new HttpError(404, "not_found");
  return profile;
}

/**
 * POST /api/first-access { profileId }
 * 10 tk once per profile; repeats are free and report already:true. The
 * claim row is inserted before the debit so a double tap cannot charge
 * twice — an insufficient balance releases the claim again.
 */
export async function handleFirstAccess(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  const profile = await requireProfile(env, body.profileId);

  const existing = await env.DB.prepare(
    "SELECT created_at FROM first_access WHERE tg_id = ?1 AND profile_id = ?2",
  )
    .bind(user.tg_id, profile.id)
    .first<{ created_at: number }>();
  if (existing) {
    return json({
      profileId: profile.id,
      already: true,
      balanceMmk: await getBalance(env.DB, user.tg_id),
    });
  }

  try {
    await env.DB.prepare(
      "INSERT INTO first_access (tg_id, profile_id, created_at) VALUES (?1, ?2, ?3)",
    )
      .bind(user.tg_id, profile.id, now)
      .run();
  } catch {
    // Concurrent claim won the race; that request owns the charge.
    return json({
      profileId: profile.id,
      already: true,
      balanceMmk: await getBalance(env.DB, user.tg_id),
    });
  }

  const result = await debitTokens(env.DB, {
    tgId: user.tg_id,
    tokens: FIRST_ACCESS_TOKENS,
    now,
    kind: "first_access",
  });
  if (!result.ok) {
    await env.DB.prepare("DELETE FROM first_access WHERE tg_id = ?1 AND profile_id = ?2")
      .bind(user.tg_id, profile.id)
      .run();
    return json({ error: result.reason, balanceMmk: result.balanceMmk }, 409);
  }
  return json({ profileId: profile.id, already: false, balanceMmk: result.balanceMmk });
}

/**
 * POST /api/love-note { profileId, text }
 * 5 tk per note, stored for the profile (admin reads them via
 * GET /admin/love-notes). Paid, so no spam gate beyond validation.
 */
export async function handleLoveNote(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  const profile = await requireProfile(env, body.profileId);
  const text = normalizeCommentBody(body.text);
  if (!text || [...text].length > LOVE_NOTE_MAX_LEN) {
    throw new HttpError(400, "bad_text");
  }

  const result = await debitTokens(env.DB, {
    tgId: user.tg_id,
    tokens: LOVE_NOTE_TOKENS,
    now,
    kind: "love_note",
    record: async () => {
      const row = await env.DB.prepare(
        `INSERT INTO love_notes (tg_id, profile_id, body, tokens, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`,
      )
        .bind(user.tg_id, profile.id, text, LOVE_NOTE_TOKENS, now)
        .first<{ id: number }>();
      return row?.id ?? 0;
    },
  });
  if (!result.ok) {
    return json({ error: result.reason, balanceMmk: result.balanceMmk }, 409);
  }
  return json({ profileId: profile.id, balanceMmk: result.balanceMmk });
}
