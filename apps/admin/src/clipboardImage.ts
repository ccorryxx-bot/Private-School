/**
 * Profile picture from the clipboard (D57). Two ways in, same result:
 *  - readClipboardImage(): the "Clipboard ကနေ ထည့်မယ်" button (Clipboard API, one browser permission prompt).
 *  - imageFromPasteEvent(): plain Ctrl+V / Cmd+V inside the profile panel (no permission needed).
 * fitProfilePic() turns every profile picture into a small WebP (D65) before upload, whatever the
 * source (file picker, clipboard, paste), so the worker and the apps only ever serve light images.
 */

/** Mirrors MAX_PIC_BYTES and PIC_EXT_BY_TYPE in apps/worker/src/routes/admin.ts. */
export const PIC_MAX_BYTES = 5 * 1024 * 1024;
const OK_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};
/** Longest side after the re-encode: a profile tile shows at about 56-170 px, 512 covers 3x screens. */
const MAX_SIDE = 512;
const WEBP_QUALITIES = [0.85, 0.7, 0.5];
const JPEG_QUALITIES = [0.92, 0.85, 0.75, 0.6];
/** A WebP already this light and this small is left alone, so running the conversion twice never re-encodes. */
const KEEP_WEBP_BYTES = 150 * 1024;

export type ClipboardImageErrorCode = "unsupported" | "denied" | "empty" | "bad_image";

export class ClipboardImageError extends Error {
  readonly code: ClipboardImageErrorCode;
  constructor(code: ClipboardImageErrorCode) {
    super(code);
    this.name = "ClipboardImageError";
    this.code = code;
  }
}

function stampedName(type: string): string {
  return `clipboard-${Date.now()}.${EXT_BY_TYPE[type] ?? "png"}`;
}

/** First image in a paste event, or null when the clipboard only holds text. */
export function imageFromPasteEvent(event: ClipboardEvent): File | null {
  const data = event.clipboardData;
  if (!data) return null;
  for (const file of Array.from(data.files)) {
    if (file.type.startsWith("image/")) return file;
  }
  for (const item of Array.from(data.items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  return null;
}

/** Reads the first image from the system clipboard (user gesture required). */
export async function readClipboardImage(): Promise<File> {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== "function") {
    throw new ClipboardImageError("unsupported");
  }
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch (err) {
    if (err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
      throw new ClipboardImageError("denied");
    }
    throw new ClipboardImageError("empty");
  }
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith("image/"));
    if (!type) continue;
    const blob = await item.getType(type);
    return new File([blob], stampedName(type), { type });
  }
  throw new ClipboardImageError("empty");
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Draws the bitmap at w x h. `flatten` paints white first (JPEG has no alpha); WebP keeps transparency. */
function drawToCanvas(bitmap: ImageBitmap, w: number, h: number, flatten: boolean): HTMLCanvasElement | null {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (flatten) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
  }
  ctx.drawImage(bitmap, 0, 0, w, h);
  return canvas;
}

/** Pasted files named "image.png" get a clear timestamped name; real file names stay. */
function named(file: File): File {
  return /^image\.[a-z]+$/i.test(file.name) || file.name === ""
    ? new File([file], stampedName(file.type), { type: file.type })
    : file;
}

/**
 * Returns the file to upload (D65): a WebP at most 512 px on the long side, usually 20-60 KB.
 * - A small WebP that is already light is returned untouched (same File object), so the
 *   conversion is idempotent.
 * - A tiny JPEG/PNG that WebP would make larger also stays as it is.
 * - Animated GIFs become a still frame (fine for an avatar).
 * - If this browser cannot encode WebP (canvas hands back another type), it falls back to a
 *   downscaled JPEG, which is what this function produced before.
 * The worker still validates type and size itself; this only makes the files lighter.
 */
export async function fitProfilePic(file: File, maxSide = MAX_SIDE, keepBytes = KEEP_WEBP_BYTES): Promise<File> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new ClipboardImageError("bad_image");
  }
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  if (file.type === "image/webp" && file.size <= keepBytes && scale === 1) {
    bitmap.close();
    return named(file);
  }
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = drawToCanvas(bitmap, w, h, false);
  if (!canvas) {
    bitmap.close();
    throw new ClipboardImageError("bad_image");
  }
  for (const quality of WEBP_QUALITIES) {
    const blob = await encode(canvas, "image/webp", quality);
    if (!blob || blob.type !== "image/webp") break; // no WebP encoder here: JPEG fallback below
    if (blob.size <= PIC_MAX_BYTES) {
      bitmap.close();
      const tinyOriginal =
        scale === 1 &&
        (file.type === "image/jpeg" || file.type === "image/png") &&
        file.size <= PIC_MAX_BYTES &&
        blob.size >= file.size;
      return tinyOriginal ? named(file) : new File([blob], stampedName("image/webp"), { type: "image/webp" });
    }
  }

  const flat = drawToCanvas(bitmap, w, h, true);
  bitmap.close();
  if (!flat) throw new ClipboardImageError("bad_image");
  for (const quality of JPEG_QUALITIES) {
    const blob = await encode(flat, "image/jpeg", quality);
    if (blob && blob.size <= PIC_MAX_BYTES) {
      return new File([blob], stampedName("image/jpeg"), { type: "image/jpeg" });
    }
  }
  throw new ClipboardImageError("bad_image");
}

/** D82: Last Show background: same conversion, long side up to 1350 px, never cropped. */
export function fitBackground(file: File): Promise<File> {
  return fitProfilePic(file, 1350, 400 * 1024);
}

/** True when the image is too narrow to stay sharp as a full-width background. */
export async function isLowResBackground(file: File): Promise<boolean> {
  const bitmap = await createImageBitmap(file);
  const low = bitmap.width < 720;
  bitmap.close();
  return low;
}

export interface ExtraPhotoPair {
  /** Re-encoded full JPEG (paid bytes; EXIF stripped by the canvas round-trip). */
  full: File;
  /** Separate blurred teaser JPEG — never a CSS blur over the full image. */
  thumb: File;
  width: number;
  height: number;
}

/**
 * D105 extra photo pair. Full: long side capped at 1600 px, JPEG. Thumb: the
 * image is crushed to a 24 px-wide core and scaled back up with smoothing +
 * blur + darkening, so the teaser object itself carries no recoverable detail
 * (the Worker serves it publicly, like a poster).
 */
export async function makeExtraPhotoPair(file: File): Promise<ExtraPhotoPair> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new ClipboardImageError("bad_image");
  }
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const fullCanvas = drawToCanvas(bitmap, w, h, true);
    if (!fullCanvas) throw new ClipboardImageError("bad_image");
    let full: File | null = null;
    for (const quality of JPEG_QUALITIES) {
      const blob = await encode(fullCanvas, "image/jpeg", quality);
      if (blob && blob.type === "image/jpeg" && blob.size <= PIC_MAX_BYTES) {
        full = new File([blob], stampedName("image/jpeg"), { type: "image/jpeg" });
        break;
      }
    }
    if (!full) throw new ClipboardImageError("bad_image");

    // Blurred thumb: crush -> upscale. The crush is what destroys the detail;
    // the blur/darken only makes it read as a locked teaser.
    const coreW = 24;
    const coreH = Math.max(1, Math.round((bitmap.height / bitmap.width) * coreW));
    const core = drawToCanvas(bitmap, coreW, coreH, true);
    if (!core) throw new ClipboardImageError("bad_image");
    const thumbW = 480;
    const thumbH = Math.max(1, Math.round((bitmap.height / bitmap.width) * thumbW));
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = thumbW;
    thumbCanvas.height = thumbH;
    const ctx = thumbCanvas.getContext("2d");
    if (!ctx) throw new ClipboardImageError("bad_image");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    try {
      ctx.filter = "blur(10px) brightness(0.82) saturate(0.85)";
    } catch {
      // Canvas filter unsupported: the crushed upscale is already unreadable.
    }
    // Draw slightly oversized so the blur edge halo stays outside the frame.
    ctx.drawImage(core, -16, -16, thumbW + 32, thumbH + 32);
    const thumbBlob = await encode(thumbCanvas, "image/jpeg", 0.8);
    if (!thumbBlob || thumbBlob.type !== "image/jpeg") throw new ClipboardImageError("bad_image");
    const thumb = new File([thumbBlob], stampedName("image/jpeg"), { type: "image/jpeg" });
    return { full, thumb, width: w, height: h };
  } finally {
    bitmap.close();
  }
}
