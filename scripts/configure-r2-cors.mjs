#!/usr/bin/env node
/**
 * One-time R2 bucket CORS setup for presigned multipart uploads.
 *
 * The dashboard browser PUTs parts directly to R2, so the bucket must allow
 * cross-origin PUT/GET/HEAD from the dashboard origin and expose the ETag
 * header (the browser needs each part's ETag to complete the upload).
 *
 * Usage (values come from the environment, never printed):
 *   $env:R2_S3_ENDPOINT = "https://<account>.r2.cloudflarestorage.com"
 *   $env:R2_S3_ACCESS_KEY_ID = "…"       # dedicated R2 API token, Object Read & Write
 *   $env:R2_S3_SECRET_ACCESS_KEY = "…"
 *   $env:ALLOWED_ORIGIN = "https://private-school-admin.ccorryxx.workers.dev"  # optional
 *   node scripts\configure-r2-cors.mjs
 */
import { createHash, createHmac } from "node:crypto";

const BUCKET = process.env.R2_BUCKET?.trim() || "private-school-media-apac";
const ENDPOINT = process.env.R2_S3_ENDPOINT?.trim().replace(/\/+$/, "");
const ACCESS_KEY_ID = process.env.R2_S3_ACCESS_KEY_ID?.trim();
const SECRET_ACCESS_KEY = process.env.R2_S3_SECRET_ACCESS_KEY?.trim();
const ALLOWED_ORIGIN =
  process.env.ALLOWED_ORIGIN?.trim() || "https://private-school-admin.ccorryxx.workers.dev";

const missing = [];
if (!ENDPOINT) missing.push("R2_S3_ENDPOINT");
if (!ACCESS_KEY_ID) missing.push("R2_S3_ACCESS_KEY_ID");
if (!SECRET_ACCESS_KEY) missing.push("R2_S3_SECRET_ACCESS_KEY");
if (missing.length > 0) {
  console.error(`Missing required env: ${missing.join(", ")}`);
  process.exit(1);
}

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const BODY =
  "<CORSConfiguration><CORSRule>" +
  `<AllowedOrigin>${escapeXml(ALLOWED_ORIGIN)}</AllowedOrigin>` +
  "<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>" +
  "<AllowedHeader>Content-Type</AllowedHeader>" +
  "<ExposeHeader>ETag</ExposeHeader><ExposeHeader>Content-Length</ExposeHeader>" +
  "<MaxAgeSeconds>3600</MaxAgeSeconds>" +
  "</CORSRule></CORSConfiguration>";

function awsEncode(value) {
  return encodeURIComponent(value).replace(
    /[!*'()]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function amzDates(now) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

const { amzDate, dateStamp } = amzDates(new Date());
const payloadHash = createHash("sha256").update(BODY).digest("hex");
const host = new URL(ENDPOINT).host;
const scope = `${dateStamp}/auto/s3/aws4_request`;
const canonicalUri = `/${awsEncode(BUCKET)}`;
const canonicalQuery = "cors=";
const headers = {
  "content-type": "application/xml",
  host,
  "x-amz-content-sha256": payloadHash,
  "x-amz-date": amzDate,
};
const sortedNames = Object.keys(headers).sort();
const canonicalHeaders = sortedNames.map((n) => `${n}:${headers[n]}\n`).join("");
const canonicalRequest = [
  "PUT",
  canonicalUri,
  canonicalQuery,
  canonicalHeaders,
  sortedNames.join(";"),
  payloadHash,
].join("\n");
const stringToSign = [
  "AWS4-HMAC-SHA256",
  amzDate,
  scope,
  createHash("sha256").update(canonicalRequest).digest("hex"),
].join("\n");
const kDate = hmac(`AWS4${SECRET_ACCESS_KEY}`, dateStamp);
const kRegion = hmac(kDate, "auto");
const kService = hmac(kRegion, "s3");
const kSigning = hmac(kService, "aws4_request");
const signature = hmac(kSigning, stringToSign).toString("hex");
const authorization =
  `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/${scope}, ` +
  `SignedHeaders=${sortedNames.join(";")}, Signature=${signature}`;

const url = `${ENDPOINT}/${awsEncode(BUCKET)}?cors`;
const res = await fetch(url, {
  method: "PUT",
  headers: {
    Authorization: authorization,
    "Content-Type": "application/xml",
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  },
  body: BODY,
});

if (!res.ok) {
  const text = await res.text().catch(() => "");
  console.error(`PutBucketCors failed: HTTP ${res.status} ${text.slice(0, 500)}`);
  process.exit(1);
}
console.log(
  `CORS configured on ${BUCKET}: PUT/GET/HEAD from ${ALLOWED_ORIGIN}, ETag exposed.`,
);
