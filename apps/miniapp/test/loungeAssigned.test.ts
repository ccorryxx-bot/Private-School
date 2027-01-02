import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D159 Lounge Tonight gating + Free nav label", () => {
  it("only the assigned room row is Enter-clickable; others are Tomorrow silhouettes", () => {
    const lounge = read("../src/components/LoungeView.vue");
    expect(lounge).toContain("assignedProfileId?: string | null");
    expect(lounge).toContain("profileId === props.assignedProfileId");
    expect(lounge).toContain(':disabled="!tonightEnterable(t.profileId)"');
    expect(lounge).toContain("🔒 Opens tomorrow");
    expect(lounge).toContain('class="tomorrow-pill">Tomorrow</span>');
    expect(lounge).toContain('v-if="tonightEnterable(t.profileId)" class="enter-pill"');
    // Assigned room is guaranteed present (synthetic row) and sorted first.
    expect(lounge).toContain("const tonightRows = computed");
    expect(lounge).toContain("rows.some((t) => t.profileId === assignedId)");
  });

  it("App passes the same assignment that drives the Rooms hero (skip updates it)", () => {
    const app = read("../src/App.vue");
    expect(app).toContain(':assigned-profile-id="assignedRoom?.profileId ?? null"');
    expect(app).toContain(':assigned-profile="assignedProfile"');
    expect(app).toContain("assignedRoom.value = next");
  });

  it("bottom nav label More becomes Free, tab id unchanged", () => {
    const nav = read("../src/components/BottomNav.vue");
    expect(nav).toContain('{ id: "more", label: "Free", icon: "live" }');
    expect(nav).not.toContain('label: "More"');
  });
});
