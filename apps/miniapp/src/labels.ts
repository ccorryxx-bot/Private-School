import type { CatalogVideo, ContentLabel, ProfileGroup } from "./api";

export type LabelIconName = "sparkles" | "clapper" | "trophy";

export interface LabelMeta {
  sectionTitle: string;
  /** Compact card-chip text (section header carries the full title). */
  chipText: string;
  icon: LabelIconName;
  /** Display color (lightened family variants so they pass on black). */
  color: string;
}

export const CONTENT_LABELS: ContentLabel[] = ["ai-generation", "classic", "honors"];

export const LABEL_META: Record<ContentLabel, LabelMeta> = {
  "ai-generation": { sectionTitle: "AI-Generation", chipText: "AI", icon: "sparkles", color: "#a78bfa" },
  classic: { sectionTitle: "Classic", chipText: "CLASSIC", icon: "clapper", color: "#d1d5db" },
  honors: { sectionTitle: "Honors", chipText: "HONORS", icon: "trophy", color: "#e3b341" },
};

export function isContentLabel(value: unknown): value is ContentLabel {
  return value === "ai-generation" || value === "classic" || value === "honors";
}

/** Most common video label; ties break by CONTENT_LABELS order (deterministic). */
export function mostCommonLabel(videos: CatalogVideo[]): ContentLabel | null {
  const counts = new Map<ContentLabel, number>();
  for (const v of videos) {
    if (isContentLabel(v.label)) counts.set(v.label, (counts.get(v.label) ?? 0) + 1);
  }
  let best: ContentLabel | null = null;
  let bestCount = 0;
  for (const label of CONTENT_LABELS) {
    const n = counts.get(label) ?? 0;
    if (n > bestCount) {
      best = label;
      bestCount = n;
    }
  }
  return best;
}

/** Effective profile label: own label, else most common among its videos, else null. */
export function effectiveProfileLabel(profile: ProfileGroup): ContentLabel | null {
  if (isContentLabel(profile.label)) return profile.label;
  return mostCommonLabel(profile.videos);
}

/** Effective video label: own label, else the owning profile's label, else null. */
export function effectiveVideoLabel(
  video: CatalogVideo,
  profileLabel?: ContentLabel | null,
): ContentLabel | null {
  if (isContentLabel(video.label)) return video.label;
  return isContentLabel(profileLabel) ? profileLabel : null;
}
