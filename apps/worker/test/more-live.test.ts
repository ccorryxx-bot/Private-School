import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import { parseMoreLive } from "../src/lib/more-live";
import { resetMoreLiveCache } from "../src/routes/more";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

/**
 * D135 More live grid. Upstream shape below mirrors the 2026-12-28 probe of
 * the public models feed (field names only; invented usernames/counts).
 */

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

function upstreamModel(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    username: "Mika_Chan",
    viewersCount: 100,
    status: "public",
    isLive: true,
    isOnline: true,
    broadcastGender: "female",
    previewUrlThumbSmall: "https://static-proxy.strpst.com/previews/a/b/c/abc-thumb-small",
    avatarUrl: "https://static-proxy.strpst.com/avatars/a/b/c/abc-full",
    hlsPlaylist: "https://example.invalid/never-leaks.m3u8",
    ...partial,
  };
}

describe("parseMoreLive", () => {
  it("keeps public live solo rooms, sorts by viewers desc, caps at 20", () => {
    const models = Array.from({ length: 30 }, (_, i) =>
      upstreamModel({ username: `model_${i}`, viewersCount: i * 10 }),
    );
    const out = parseMoreLive({ models });
    expect(out).toHaveLength(20);
    expect(out[0]).toMatchObject({ username: "model_29", viewers: 290 });
    expect(out[19]?.viewers).toBe(100);
    expect(out[0]?.url).toBe("https://stripchat.com/model_29");
    expect(out[0]?.previewUrl).toContain("static-proxy.strpst.com");
  });

  it("drops private/group/offline/couple rows and bad usernames, dedupes", () => {
    const out = parseMoreLive({
      models: [
        upstreamModel({ username: "good_one", viewersCount: 5 }),
        upstreamModel({ username: "GOOD_ONE", viewersCount: 999 }),
        upstreamModel({ username: "in_group", status: "groupShow" }),
        upstreamModel({ username: "in_private", status: "private" }),
        upstreamModel({ username: "offline", status: "off", isLive: false }),
        upstreamModel({ username: "couple", broadcastGender: "group" }),
        upstreamModel({ username: "bad name!" }),
        upstreamModel({ username: "../escape" }),
        "not-an-object",
        null,
      ],
    });
    expect(out.map((m) => m.username)).toEqual(["good_one"]);
  });

  it("never leaks stream URLs and only allows the static-proxy preview host", () => {
    const out = parseMoreLive({
      models: [
        upstreamModel({
          username: "evil_preview",
          previewUrlThumbSmall: "https://evil.example/x.jpg",
          avatarUrl: "http://static-proxy.strpst.com/avatars/a-full",
        }),
        upstreamModel({
          username: "avatar_fallback",
          previewUrlThumbSmall: "not a url",
        }),
      ],
    });
    expect(JSON.stringify(out)).not.toContain("m3u8");
    expect(out.find((m) => m.username === "evil_preview")?.previewUrl).toBeNull();
    expect(out.find((m) => m.username === "avatar_fallback")?.previewUrl).toContain("/avatars/");
  });

  it("honest empty on malformed payloads; viewers sanitized", () => {
    expect(parseMoreLive(null)).toEqual([]);
    expect(parseMoreLive({})).toEqual([]);
    expect(parseMoreLive({ models: "nope" })).toEqual([]);
    const out = parseMoreLive({
      models: [upstreamModel({ username: "nan_viewers", viewersCount: Number.NaN })],
    });
    expect(out[0]?.viewers).toBe(0);
  });
});

describe("GET /api/more/live", () => {
  let db: SqliteD1;

  function req(token?: string): Request {
    return new Request("https://api.test/api/more/live", {
      headers: { Origin: ORIGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
  }

  async function login(): Promise<string> {
    const initData = buildInitData(userFields(42, NOW - 5, "user42"));
    const res = await handle(
      new Request("https://api.test/api/auth", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ initData }),
      }),
      makeEnv(db),
      NOW,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  beforeEach(() => {
    db = new SqliteD1();
    resetMoreLiveCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetMoreLiveCache();
  });

  it("requires a verified session", async () => {
    expect((await handle(req(), makeEnv(db), NOW)).status).toBe(401);
  });

  it("proxies, filters and caches the upstream feed for 60s", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        models: [
          upstreamModel({ username: "quiet", viewersCount: 10 }),
          upstreamModel({ username: "busy", viewersCount: 900 }),
          upstreamModel({ username: "groupy", status: "groupShow", viewersCount: 5000 }),
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const token = await login();

    const first = await handle(req(token), makeEnv(db), NOW);
    expect(first.status).toBe(200);
    const body = (await first.json()) as { models: { username: string }[]; stale: boolean };
    expect(body.models.map((m) => m.username)).toEqual(["busy", "quiet"]);
    expect(body.stale).toBe(false);

    const second = await handle(req(token), makeEnv(db), NOW);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the mirror host when the first upstream refuses", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes("stripchat.com")
        ? new Response("blocked", { status: 403 })
        : Response.json({ models: [upstreamModel({ username: "mirror_ok" })] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const token = await login();
    const res = await handle(req(token), makeEnv(db), NOW);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { models: { username: string; url: string }[] };
    expect(body.models[0]?.username).toBe("mirror_ok");
    // Links always point at stripchat, whichever host served the feed.
    expect(body.models[0]?.url).toBe("https://stripchat.com/mirror_ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("502 live_unavailable when every upstream fails (no fake models)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    const token = await login();
    const res = await handle(req(token), makeEnv(db), NOW);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("live_unavailable");
  });
});
