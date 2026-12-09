export type RangeResolution =
  | { ok: true; start: number; end: number }
  | { ok: false };

/**
 * Resolves a Range header against the object size and the token byte limit.
 *
 * `end` is inclusive (HTTP semantics), so a limit of `lim` bytes caps the last
 * served byte at index `lim - 1`. Bytes past the limit are never served: the
 * end is clamped down to the limit, and a request starting at or past the
 * limit is unsatisfiable (416). Multi-range and malformed headers are also
 * unsatisfiable rather than ignored, so a bad header can never widen access.
 * With no Range header the response starts at 0, clamped the same way.
 */
export function resolveRange(
  header: string | null,
  size: number,
  lim: number | null,
): RangeResolution {
  if (!Number.isSafeInteger(size) || size <= 0) return { ok: false };
  const limit = lim === null ? size : Math.min(lim, size);
  if (limit <= 0) return { ok: false };

  if (header === null) return { ok: true, start: 0, end: limit - 1 };

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { ok: false };
  const [, first, last] = match;
  if (first === "" && last === "") return { ok: false };

  let start: number;
  let requestedEnd: number;
  if (first === "") {
    // Suffix range: last N bytes of the object. N = 0 is invalid per RFC 9110.
    const suffix = Number(last);
    if (suffix === 0) return { ok: false };
    start = Math.max(size - suffix, 0);
    requestedEnd = size - 1;
  } else {
    start = Number(first);
    requestedEnd = last === "" ? size - 1 : Number(last);
  }

  if (start >= size) return { ok: false };
  if (requestedEnd < start) return { ok: false };
  if (start >= limit) return { ok: false };

  return { ok: true, start, end: Math.min(requestedEnd, limit - 1) };
}
