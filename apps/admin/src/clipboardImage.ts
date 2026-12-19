/**
 * Profile picture from the clipboard (D57). Two ways in, same result:
 *  - readClipboardImage(): the "Clipboard ကနေ ထည့်မယ်" button (Clipboard API, one browser permission prompt).
 *  - imageFromPasteEvent(): plain Ctrl+V / Cmd+V inside the profile panel (no permission needed).
 * fitProfilePic() keeps every image under the worker's 5 MB / jpeg-png-webp-gif rules.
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
/** Longest side after a re-encode: plenty for a profile tile, keeps files small. */
const MAX_SIDE = 2000;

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

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

/**
 * Returns a file the worker will accept: untouched when it is already an allowed
 * type under 5 MB (pasted screenshots keep their PNG quality), otherwise a
 * downscaled JPEG. Pasted files named "image.png" get a clear timestamped name.
 */
export async function fitProfilePic(file: File): Promise<File> {
  if (OK_TYPES.has(file.type) && file.size <= PIC_MAX_BYTES) {
    return /^image\.[a-z]+$/i.test(file.name) || file.name === ""
      ? new File([file], stampedName(file.type), { type: file.type })
      : file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ClipboardImageError("bad_image");
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    throw new ClipboardImageError("bad_image");
  }
  ctx.fillStyle = "#ffffff"; // JPEG has no alpha: flatten transparent PNGs onto white
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  for (const quality of [0.92, 0.85, 0.75, 0.6]) {
    const blob = await encode(canvas, quality);
    if (blob && blob.size <= PIC_MAX_BYTES) {
      return new File([blob], stampedName("image/jpeg"), { type: "image/jpeg" });
    }
  }
  throw new ClipboardImageError("bad_image");
}
