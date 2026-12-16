/**
 * Per-isolate memo for the lookups that sat in front of every media request
 * (the videos row in D1, an R2 object size). From Myanmar the database was in
 * ENAM, so each request paid long round trips before the first byte (D34).
 * Keyed per binding object in a WeakMap, so isolates and tests never share
 * entries. The TTL is short on purpose: an unpublish or a re-process shows up
 * within MEMO_TTL_SEC. Authorization never comes from this memo: the byte or
 * segment limit is inside the signed token.
 */
export const MEMO_TTL_SEC = 30;
const MEMO_MAX_ENTRIES = 256;
type MemoEntry = { exp: number; v: unknown };
const memos = new WeakMap<object, Map<string, MemoEntry>>();

export function memoOf(owner: object): Map<string, MemoEntry> {
  let m = memos.get(owner);
  if (!m) {
    m = new Map();
    memos.set(owner, m);
  }
  return m;
}

export function memoGet<T>(owner: object, key: string, now: number): T | undefined {
  const m = memoOf(owner);
  const e = m.get(key);
  if (!e) return undefined;
  if (e.exp <= now) {
    m.delete(key);
    return undefined;
  }
  return e.v as T;
}

export function memoSet(owner: object, key: string, v: unknown, now: number): void {
  const m = memoOf(owner);
  if (m.size >= MEMO_MAX_ENTRIES) m.clear();
  m.set(key, { exp: now + MEMO_TTL_SEC, v });
}
