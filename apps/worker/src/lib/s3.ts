import { bytesToHex, hmacSha256, utf8 } from "./encoding";
import type { Env } from "../env";

/**
 * Minimal AWS Signature Version 4 signer for R2's S3 API.
 *
 * Presigned UploadPart URLs let the browser PUT parts straight to R2, so the
 * file bytes never travel through the Worker request body (workers.dev caps
 * that at 100 MB and answers 413, which browsers surface as a network error).
 * Server-side calls (Create/Complete/Abort/ListParts) use header auth.
 * Region is "auto", service is "s3", payload is UNSIGNED-PAYLOAD for presigned
 * URLs and the real SHA-256 hex for signed requests.
 */

export const R2_BUCKET = "private-school-media-apac";
export const PART_SIZE_BYTES = 10 * 1024 * 1024;
export const PRESIGN_EXPIRES_SEC = 2 * 60 * 60;
const REGION = "auto";
const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";
const MAX_PART_NUMBER = 10000;

export interface S3Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Raised for non-2xx S3 responses. Carries only the HTTP status and the S3
 *  error code (public identifiers) — never key material or signatures. */
export class S3Error extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

/** Null when the endpoint or either key is missing. Routes answer 500
 *  `upload_not_configured` so the worker keeps running before the owner
 *  provisions the dedicated R2 API token. */
export function s3ConfigFromEnv(env: Env): S3Config | null {
  const endpoint = env.R2_S3_ENDPOINT?.trim().replace(/\/+$/, "");
  const accessKeyId = env.R2_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  return { endpoint, accessKeyId, secretAccessKey, bucket: R2_BUCKET };
}

/** SigV4 canonical encoding: unreserved A-Za-z0-9-_.~ pass through. */
function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!*'()]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalUri(config: S3Config, key: string): string {
  const path = `/${config.bucket}/${key}`;
  return path.split("/").map(awsEncode).join("/");
}

function objectUrl(config: S3Config, key: string): string {
  return `${config.endpoint}${canonicalUri(config, key)}`;
}

function canonicalQuery(query: Record<string, string>): string {
  return Object.keys(query)
    .sort()
    .map((name) => `${awsEncode(name)}=${awsEncode(query[name] ?? "")}`)
    .join("&");
}

function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

async function signingKey(secretAccessKey: string, dateStamp: string): Promise<Uint8Array> {
  const kDate = await hmacSha256(utf8(`AWS4${secretAccessKey}`), utf8(dateStamp));
  const kRegion = await hmacSha256(kDate, utf8(REGION));
  const kService = await hmacSha256(kRegion, utf8(SERVICE));
  return hmacSha256(kService, utf8("aws4_request"));
}

function credentialScope(dateStamp: string): string {
  return `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
}

/**
 * Presigned PUT URL for one multipart part. Only `host` is signed, so the
 * browser needs no custom signed headers (an unsigned Content-Type from the
 * Blob slice is ignored by R2 and does not break the signature).
 */
export async function presignUploadPart(
  config: S3Config,
  key: string,
  uploadId: string,
  partNumber: number,
  now: Date = new Date(),
  expiresSec: number = PRESIGN_EXPIRES_SEC,
): Promise<string> {
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
    throw new Error("bad_part_number");
  }
  const { amzDate, dateStamp } = amzDates(now);
  const query: Record<string, string> = {
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${config.accessKeyId}/${credentialScope(dateStamp)}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expiresSec),
    "X-Amz-SignedHeaders": "host",
    partNumber: String(partNumber),
    uploadId,
  };
  const host = new URL(config.endpoint).host;
  const canonicalRequest = [
    "PUT",
    canonicalUri(config, key),
    canonicalQuery(query),
    `host:${host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope(dateStamp),
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const signature = bytesToHex(
    await hmacSha256(await signingKey(config.secretAccessKey, dateStamp), utf8(stringToSign)),
  );
  return `${objectUrl(config, key)}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

interface SignedRequestOptions {
  method: string;
  key: string;
  query?: Record<string, string>;
  body?: string;
  contentType?: string;
}

async function signedFetch(
  config: S3Config,
  opts: SignedRequestOptions,
  now: Date,
  fetchFn: FetchFn,
): Promise<Response> {
  const { amzDate, dateStamp } = amzDates(now);
  const payloadHash = await sha256Hex(opts.body ?? "");
  const host = new URL(config.endpoint).host;
  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (opts.contentType) headers["content-type"] = opts.contentType;
  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map((n) => `${n}:${headers[n]}\n`).join("");
  const canonicalRequest = [
    opts.method,
    canonicalUri(config, opts.key),
    canonicalQuery(opts.query ?? {}),
    canonicalHeaders,
    sortedNames.join(";"),
    payloadHash,
  ].join("\n");
  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope(dateStamp),
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const signature = bytesToHex(
    await hmacSha256(await signingKey(config.secretAccessKey, dateStamp), utf8(stringToSign)),
  );
  const authorization =
    `${ALGORITHM} Credential=${config.accessKeyId}/${credentialScope(dateStamp)}, ` +
    `SignedHeaders=${sortedNames.join(";")}, Signature=${signature}`;
  const qs = canonicalQuery(opts.query ?? {});
  const url = `${objectUrl(config, opts.key)}${qs ? `?${qs}` : ""}`;
  const initHeaders: Record<string, string> = {
    Authorization: authorization,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (opts.contentType) initHeaders["Content-Type"] = opts.contentType;
  return fetchFn(url, { method: opts.method, headers: initHeaders, body: opts.body });
}

function xmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  const raw = match?.[1];
  if (raw === undefined) return null;
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

function escapeXml(value: string): string {
  // Element text only: quotes need no escaping outside attributes.
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Browser ETags arrive quoted or bare; CompleteMultipartUpload wants quoted. */
export function normalizeEtag(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed;
}

async function s3ErrorFrom(res: Response): Promise<S3Error> {
  const code = xmlTag(await res.text().catch(() => ""), "Code") ?? `s3_http_${res.status}`;
  return new S3Error(res.status, code);
}

const defaultFetch: FetchFn = (input, init) => fetch(input, init);

/** POST ?uploads — returns the new multipart upload id for `key`. */
export async function createMultipartUpload(
  config: S3Config,
  key: string,
  now: Date = new Date(),
  fetchFn: FetchFn = defaultFetch,
): Promise<string> {
  const res = await signedFetch(config, { method: "POST", key, query: { uploads: "" } }, now, fetchFn);
  if (!res.ok) throw await s3ErrorFrom(res);
  const uploadId = xmlTag(await res.text(), "UploadId");
  if (!uploadId) throw new S3Error(res.status, "missing_upload_id");
  return uploadId;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

/** POST ?uploadId=… with the CompleteMultipartUpload XML body. */
export async function completeMultipartUpload(
  config: S3Config,
  key: string,
  uploadId: string,
  parts: CompletedPart[],
  now: Date = new Date(),
  fetchFn: FetchFn = defaultFetch,
): Promise<void> {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const body =
    "<CompleteMultipartUpload>" +
    sorted
      .map(
        (p) =>
          `<Part><PartNumber>${p.partNumber}</PartNumber>` +
          `<ETag>${escapeXml(`"${normalizeEtag(p.etag)}"`)}</ETag></Part>`,
      )
      .join("") +
    "</CompleteMultipartUpload>";
  const res = await signedFetch(
    config,
    { method: "POST", key, query: { uploadId }, body, contentType: "application/xml" },
    now,
    fetchFn,
  );
  if (!res.ok) throw await s3ErrorFrom(res);
  // S3/R2 can answer 200 with an embedded <Error> document.
  const text = await res.text().catch(() => "");
  const code = xmlTag(text, "Code");
  if (code && text.includes("<Error>")) throw new S3Error(res.status, code);
}

/** DELETE ?uploadId=… — discards any uploaded (but uncompleted) parts. */
export async function abortMultipartUpload(
  config: S3Config,
  key: string,
  uploadId: string,
  now: Date = new Date(),
  fetchFn: FetchFn = defaultFetch,
): Promise<void> {
  const res = await signedFetch(
    config,
    { method: "DELETE", key, query: { uploadId } },
    now,
    fetchFn,
  );
  if (!res.ok) throw await s3ErrorFrom(res);
}

/** GET ?uploadId=… — parts R2 has recorded for an in-flight upload. */
export async function listParts(
  config: S3Config,
  key: string,
  uploadId: string,
  now: Date = new Date(),
  fetchFn: FetchFn = defaultFetch,
): Promise<{ partNumber: number; etag: string; size: number }[]> {
  const res = await signedFetch(config, { method: "GET", key, query: { uploadId } }, now, fetchFn);
  if (!res.ok) throw await s3ErrorFrom(res);
  const xml = await res.text();
  const parts: { partNumber: number; etag: string; size: number }[] = [];
  for (const block of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const inner = block[1] ?? "";
    const partNumber = Number(xmlTag(inner, "PartNumber"));
    const etag = xmlTag(inner, "ETag") ?? "";
    const size = Number(xmlTag(inner, "Size") ?? "0");
    if (Number.isSafeInteger(partNumber) && etag) parts.push({ partNumber, etag, size });
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}
