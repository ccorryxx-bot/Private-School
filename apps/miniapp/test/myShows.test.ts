import { describe, expect, it } from "vitest";
import type { CatalogVideo, ProfileGroup } from "../src/api";
import { deriveMyShows, formatCountdown, formatTimeLeft, urgency } from "../src/lib/myShows";

const NOW = 1_800_000_000;

function video(partial: Partial<CatalogVideo>): CatalogVideo {
  return {
    id: "v",
    title: "title",
    price: 5100,
    currency: "MMK",
    durationSec: 100,
    previewSec: 10,
    posterUrl: null,
    clipUrl: null,
    state: "active",
    startedAt: NOW,
    expiresAt: NOW + 3600,
    positionSec: 0,
    profileId: "p1",
    ...partial,
  };
}

const profiles: ProfileGroup[] = [
  { id: "p1", name: "LovelyMiu", picUrl: "/pic/p1", videoCount: 1, videos: [] },
  { id: "p2", name: "Moe Moe", picUrl: null, videoCount: 1, videos: [] },
];

describe("deriveMyShows", () => {
  it("keeps only individually owned, unexpired, non-free shows", () => {
    const rows = deriveMyShows(
      [
        video({ id: "owned", owned: true, ownedExpiresAt: NOW + 7200 }),
        video({ id: "pass-only", owned: false, ownedExpiresAt: null }),
        video({ id: "expired", owned: true, ownedExpiresAt: NOW - 1 }),
        video({ id: "free", owned: true, ownedExpiresAt: NOW + 60, access: "free" }),
        video({ id: "legacy", owned: undefined }),
      ],
      profiles,
      NOW,
    );
    expect(rows.map((r) => r.video.id)).toEqual(["owned"]);
    expect(rows[0]).toMatchObject({ name: "LovelyMiu", picUrl: "/pic/p1", ticket: false });
  });

  it("sorts soonest expiry first, not-started last, marks tickets", () => {
    const rows = deriveMyShows(
      [
        video({ id: "later", owned: true, ownedExpiresAt: NOW + 21 * 3600 }),
        video({ id: "unstarted", owned: true, ownedExpiresAt: null }),
        video({
          id: "ticket",
          owned: true,
          ownedExpiresAt: NOW + 46 * 60,
          profileId: "p2",
          ticketTokens: 50,
        }),
      ],
      profiles,
      NOW,
    );
    expect(rows.map((r) => r.video.id)).toEqual(["ticket", "later", "unstarted"]);
    expect(rows[0]).toMatchObject({ name: "Moe Moe", ticket: true });
  });
});

describe("time formatting", () => {
  it("formats time left", () => {
    expect(formatTimeLeft(21 * 3600 + 14 * 60)).toBe("21h 14m");
    expect(formatTimeLeft(46 * 60)).toBe("46m");
    expect(formatTimeLeft(59)).toBe("<1m");
    expect(formatTimeLeft(-5)).toBe("<1m");
  });

  it("formats banner countdown and urgency bands", () => {
    expect(formatCountdown(18 * 3600 + 42 * 60 + 10)).toBe("18:42:10");
    expect(urgency(4 * 3600)).toBe("ok");
    expect(urgency(3 * 3600)).toBe("soon");
    expect(urgency(3600)).toBe("urgent");
  });
});
