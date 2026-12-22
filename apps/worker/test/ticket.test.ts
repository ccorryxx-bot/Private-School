import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const PASSWORD = "test-dashboard-password-at-least-long";
let db: SqliteD1;
let r2: FakeR2;

async function call(method: string, path: string, token?: string, json?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Origin: "https://app.example.test" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const env = makeEnv(db, { MEDIA: r2 as unknown as R2Bucket, ADMIN_DASHBOARD_PASSWORD: PASSWORD });
  const body = json === undefined ? undefined : JSON.stringify(json);
  return handle(new Request(`https://api.test${path}`, { method, headers, body }), env, NOW);
}
const tokenOf = async (res: Response) => ((await res.json()) as { token: string }).token;
const admin = async () => tokenOf(await call("POST", "/admin/login", undefined, { password: PASSWORD }));
const user = async () =>
  tokenOf(await call("POST", "/api/auth", undefined, { initData: buildInitData(userFields(42, NOW - 5)) }));
const draft = { title: "room", ticketTokens: 8, consentDeclared: true };

async function published(): Promise<string> {
  const res = await call("POST", "/admin/videos", await admin(), draft);
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { video: { id: string } }).video.id;
  await db
    .prepare("UPDATE videos SET is_published = 1, duration_sec = 100, preview_bytes = 500, full_key = 'f', blur_key = 'b' WHERE id = ?")
    .bind(id)
    .run();
  return id;
}

beforeEach(() => {
  db = new SqliteD1();
  r2 = new FakeR2();
});

describe("ticket show", () => {
  it("requires the consent declaration", async () => {
    const res = await call("POST", "/admin/videos", await admin(), { ...draft, consentDeclared: false });
    expect(await res.json()).toMatchObject({ error: "consent_declaration_required" });
  });

  it("gives a member no free entry and no full bytes", async () => {
    const id = await published();
    const t = await user();
    await db.prepare("UPDATE users SET member_until = ? WHERE tg_id = 42").bind(NOW + 9999).run();
    const state = await call("POST", `/api/videos/${id}/play`, t, {});
    expect(state.status).toBe(200);
    const { fullUrl, hls } = (await state.json()) as { fullUrl: string; hls: unknown };
    expect(hls).toBeNull();
    await r2.put("f", new Uint8Array(1000));
    const full = await call("GET", fullUrl);
    expect(full.status).toBe(403);
    expect(await full.json()).toMatchObject({ error: "ticket_required" });
  });

  it("charges tokens x 300 and cannot be turned into another type", async () => {
    const id = await published();
    const pay = await call("POST", "/api/pay", await user(), { videoId: id });
    expect(await pay.json()).toMatchObject({ error: "insufficient_balance", priceMmk: 2400 });
    const change = await call("PATCH", `/admin/videos/${id}/access`, await admin(), { access: "paid", price: 1 });
    expect(change.status).toBe(409);
  });

  it("cannot be bought with MMK directly or with Stars", async () => {
    const id = await published();
    const t = await user();
    const mmk = await call("POST", "/api/topups", t, { provider: "kbz", txnId: "123456", videoId: id });
    expect(await mmk.json()).toMatchObject({ error: "ticket_tokens_only" });
    const stars = await call("POST", "/api/stars/orders", t, { videoId: id });
    expect(await stars.json()).toMatchObject({ error: "ticket_tokens_only" });
  });

  it("takes the tokens in one call when the balance covers the ticket", async () => {
    const id = await published();
    const t = await user();
    await db.prepare("UPDATE users SET balance_mmk = 3000 WHERE tg_id = 42").run();
    const pay = await call("POST", "/api/pay", t, { videoId: id });
    expect(pay.status).toBe(201);
    expect(await pay.json()).toMatchObject({ state: "active", balanceMmk: 600 });
  });
});
