/**
 * Side-alternating brand watermark settings (D39, migration 0016).
 *
 * The player draws the AV-LIVE logo + the app host as a UI overlay. Three knobs:
 * opacity, logo size and URL text size (both % of the video frame width). The
 * owner-saved DEFAULT lives in the `settings` KV table; a video may carry its own
 * override in `videos.wm_*` (NULL = follow the default), so new videos need no
 * tuning. Effective value = video override ?? default ?? built-in.
 */

export interface WatermarkConfig {
  /** 0.06 to 0.4 */
  opacity: number;
  /** Logo width, % of the video frame width (12 to 36). */
  logoPct: number;
  /** URL text height, % of the video frame width (2 to 6). */
  urlPct: number;
}

export const WM_BOUNDS = {
  opacity: { min: 0.06, max: 0.4 },
  logoPct: { min: 12, max: 36 },
  urlPct: { min: 2, max: 6 },
} as const;

/** Built-in default (approved mockup option C): 18% opacity, 22% logo, 3% URL text. */
export const WM_BUILTIN: WatermarkConfig = { opacity: 0.18, logoPct: 22, urlPct: 3 };

const KEY = {
  opacity: "wm_opacity",
  logoPct: "wm_logo_pct",
  urlPct: "wm_url_pct",
} as const;

export interface WatermarkOverrideRow {
  wm_opacity: number | null;
  wm_logo_pct: number | null;
  wm_url_pct: number | null;
}

export interface ResolvedWatermark extends WatermarkConfig {
  /** True when the video carries its own override instead of following the default. */
  custom: boolean;
  /** URL shown under the logo. */
  url: string;
}

function inBounds(n: number, b: { min: number; max: number }): boolean {
  return Number.isFinite(n) && n >= b.min && n <= b.max;
}

/** Stored settings value -> number inside bounds, else the built-in fallback (a bad row never breaks playback). */
function settingOr(raw: string | undefined, b: { min: number; max: number }, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return inBounds(n, b) ? n : fallback;
}

/** Reads the saved default; missing or out-of-range rows fall back to the built-in value per field. */
/** The read behind getWatermarkDefault, so a route can run it inside one batch (D46). */
export function watermarkDefaultStatement(db: D1Database): D1PreparedStatement {
  return db
    .prepare("SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)")
    .bind(KEY.opacity, KEY.logoPct, KEY.urlPct);
}

export async function getWatermarkDefault(db: D1Database): Promise<WatermarkConfig> {
  const res = await watermarkDefaultStatement(db).all<{ key: string; value: string }>();
  return parseWatermarkDefault(res.results);
}

export function parseWatermarkDefault(rows: { key: string; value: string }[]): WatermarkConfig {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return {
    opacity: settingOr(byKey.get(KEY.opacity), WM_BOUNDS.opacity, WM_BUILTIN.opacity),
    logoPct: settingOr(byKey.get(KEY.logoPct), WM_BOUNDS.logoPct, WM_BUILTIN.logoPct),
    urlPct: settingOr(byKey.get(KEY.urlPct), WM_BOUNDS.urlPct, WM_BUILTIN.urlPct),
  };
}

/**
 * The URL printed under the logo (D42): the public brand URL, fixed in code so it never
 * follows MINI_APP_URL (which is the private mini app host). Change it here only.
 */
export const WATERMARK_URL = "https://avlive.fans";

/** Video override (per field) over the default; `custom` is true when any override is set. */
export function resolveWatermark(
  row: WatermarkOverrideRow,
  def: WatermarkConfig,
  url: string,
): ResolvedWatermark {
  const custom = row.wm_opacity !== null || row.wm_logo_pct !== null || row.wm_url_pct !== null;
  return {
    opacity: row.wm_opacity ?? def.opacity,
    logoPct: row.wm_logo_pct ?? def.logoPct,
    urlPct: row.wm_url_pct ?? def.urlPct,
    custom,
    url,
  };
}

export interface WatermarkInput {
  config: WatermarkConfig;
  saveAsDefault: boolean;
}

function numberField(body: Record<string, unknown>, ...names: string[]): number | null {
  for (const name of names) {
    const v = body[name];
    if (v === undefined) continue;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }
  return null;
}

/**
 * Validates a PATCH body: all three numbers are required and in bounds,
 * `saveAsDefault` must be a boolean when present. Null = invalid (400).
 */
export function parseWatermarkInput(body: Record<string, unknown>): WatermarkInput | null {
  const opacity = numberField(body, "opacity");
  const logoPct = numberField(body, "logoPct", "logo_pct");
  const urlPct = numberField(body, "urlPct", "url_pct");
  if (opacity === null || logoPct === null || urlPct === null) return null;
  if (!inBounds(opacity, WM_BOUNDS.opacity)) return null;
  if (!inBounds(logoPct, WM_BOUNDS.logoPct)) return null;
  if (!inBounds(urlPct, WM_BOUNDS.urlPct)) return null;
  const flag = body.saveAsDefault ?? body.save_as_default;
  if (flag !== undefined && typeof flag !== "boolean") return null;
  return { config: { opacity, logoPct, urlPct }, saveAsDefault: flag === true };
}

/** Upserts the three default rows; run inside the same batch as the video update so the save is atomic. */
export function watermarkDefaultStatements(
  db: D1Database,
  config: WatermarkConfig,
  now: number,
): D1PreparedStatement[] {
  const upsert = (key: string, value: number) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, String(value), now);
  return [
    upsert(KEY.opacity, config.opacity),
    upsert(KEY.logoPct, config.logoPct),
    upsert(KEY.urlPct, config.urlPct),
  ];
}
