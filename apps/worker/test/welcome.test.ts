import { beforeEach, describe, expect, it } from "vitest";
import { TgApiError } from "../src/bot/tg-api";
import {
  sendWelcome,
  welcomeButtons,
  welcomeFallbackText,
  welcomeRichHtml,
  type WelcomeData,
} from "../src/lib/welcome";
import { FakeTgApi, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const URL = "https://app.example.test";

const data = (over: Partial<WelcomeData> = {}): WelcomeData => ({
  lineupNames: ["Bunny_Jolly", "L-Grey", "Inked_Angel"],
  bonusPercent: 100,
  eyeImageUrl: `${URL}/broadcast-eye.jpg`,
  miniAppUrl: URL,
  ...over,
});

describe("welcome rich html (D155)", () => {
  it("renders eye, headline, lineup headliner-first, bonus, steps, buttons", () => {
    const html = welcomeRichHtml(data());
    expect(html).toContain(`<img src="${URL}/broadcast-eye.jpg"/>`);
    expect(html).toContain("🔥 AV-LIVE — Private School");
    expect(html).toContain("Private rooms. One night only.");
    expect(html).toContain("👑 TONIGHT'S LINEUP");
    expect(html).toContain("👑 Bunny_Jolly · L-Grey · Inked_Angel");
    expect(html).toContain("🎁 First top-up x2");
    expect(html).toContain("① Enter");
    expect(html).toContain("18+ · Recording is prohibited.");
    expect(html).toContain('type="web_app" style="primary"');
    expect(html).toContain("🔥 Enter Show");
    expect(html).toContain("🎁 Top Up x2");
    expect(html).toContain("💬 Support");
    expect(html).not.toContain("/profile-pic/");
    expect(html).not.toContain("/poster/");
  });

  it("escapes lineup names as untrusted markup", () => {
    const html = welcomeRichHtml(data({ lineupNames: ['<b>x</b>&"y"', "a<b"] }));
    expect(html).toContain("👑 &lt;b&gt;x&lt;/b&gt;&amp;\"y\" · a&lt;b");
    expect(html).not.toContain("<b>x</b>");
  });

  it("omits lineup and bonus sections when empty/ineligible", () => {
    const html = welcomeRichHtml(data({ lineupNames: [], bonusPercent: 0 }));
    expect(html).not.toContain("TONIGHT'S LINEUP");
    expect(html).not.toContain("First top-up");
    expect(html).toContain("🪙 Top Up");
    const text = welcomeFallbackText(data({ lineupNames: [], bonusPercent: 0 }));
    expect(text).not.toContain("TONIGHT");
    expect(text).toContain("AV-LIVE");
  });

  it("buttons are web_app rows on the mini app URL", () => {
    expect(welcomeButtons(data())).toEqual([
      [{ text: "🔥 Enter Show", web_app: { url: URL } }],
      [{ text: "🎁 Top Up x2", web_app: { url: URL } }],
      [{ text: "💬 Support", web_app: { url: URL } }],
    ]);
    expect(welcomeButtons(data({ miniAppUrl: null }))).toBeUndefined();
  });
});

describe("sendWelcome (D155)", () => {
  let db: SqliteD1;
  let api: FakeTgApi;
  beforeEach(() => {
    db = new SqliteD1();
    api = new FakeTgApi();
  });

  it("brand-new user (no users row) still gets the bonus line", async () => {
    await sendWelcome(api, db as unknown as D1Database, 99, 99, NOW, URL);
    expect(api.rich).toHaveLength(1);
    expect(api.rich[0]!.html).toContain("First top-up x2");
    expect(api.sent).toHaveLength(0);
  });

  it("user who already topped up gets no bonus line", async () => {
    db.exec(
      `INSERT INTO users (tg_id, username, first_seen_at, first_bonus_at) VALUES (42, 'alice', ${NOW - 100}, ${NOW - 50})`,
    );
    await sendWelcome(api, db as unknown as D1Database, 42, 42, NOW, URL);
    expect(api.rich[0]!.html).not.toContain("First top-up");
    expect(api.rich[0]!.html).toContain("🪙 Top Up");
  });

  it("definitive rich rejection falls back to plain text + buttons once", async () => {
    api.richFailsWith = new TgApiError("sendRichMessage", "bad request", 400);
    await sendWelcome(api, db as unknown as D1Database, 99, 99, NOW, URL);
    expect(api.rich).toHaveLength(0);
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]!.text).toContain("AV-LIVE — Private School");
    expect(api.sent[0]!.opts?.buttons?.[0]?.[0]).toEqual({
      text: "🔥 Enter Show",
      web_app: { url: URL },
    });
  });

  it("unknown rich error rethrows without a duplicate fallback send", async () => {
    api.richFailsWith = new Error("network down");
    await expect(
      sendWelcome(api, db as unknown as D1Database, 99, 99, NOW, URL),
    ).rejects.toThrow("network down");
    expect(api.sent).toHaveLength(0);
  });

  it("without a mini app URL sends plain text only", async () => {
    await sendWelcome(api, db as unknown as D1Database, 99, 99, NOW, undefined);
    expect(api.rich).toHaveLength(0);
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]!.opts?.buttons).toBeUndefined();
  });
});
