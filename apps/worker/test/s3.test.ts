import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  listParts,
  normalizeEtag,
  presignUploadPart,
  s3ConfigFromEnv,
  type S3Config,
} from "../src/lib/s3";
import type { Env } from "../src/env";

const CONFIG: S3Config = {
  endpoint: "https://acct123.r2.cloudflarestorage.com",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "test-secret-access-key-for-signing",
  bucket: "private-school-media",
};
const NOW = new Date("2026-01-02T03:04:05.000Z");
const AMZ_DATE = "20260102T030405Z";
const DATE_STAMP = "20260102";
const KEY = "raw/hello-baby-bd2c8285/source.mp4";

/** Independent SigV4 recomputation with node:crypto (does not reuse src/lib/s3 helpers). */
function expectedSignature(canonicalRequest: string): string {
  const scope = `${DATE_STAMP}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    AMZ_DATE,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key: string | Buffer, data: string) =>
    createHmac("sha256", key).update(data).digest();
  const kDate = hmac(`AWS4${CONFIG.secretAccessKey}`, DATE_STAMP);
  const kRegion = hmac(kDate, "auto");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  return hmac(kSigning, stringToSign).toString("hex");
}

describe("s3ConfigFromEnv", () => {
  it("returns null when endpoint or keys are missing (worker still runs pre-token)", () => {
    expect(s3ConfigFromEnv({} as Env)).toBeNull();
    expect(
      s3ConfigFromEnv({
        R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        R2_S3_ACCESS_KEY_ID: "ak",
      } as Env),
    ).toBeNull();
    expect(
      s3ConfigFromEnv({
        R2_S3_ENDPOINT: "http://insecure.example.com",
        R2_S3_ACCESS_KEY_ID: "ak",
        R2_S3_SECRET_ACCESS_KEY: "sk",
      } as Env),
    ).toBeNull();
  });

  it("trims a trailing slash and uses the media bucket", () => {
    const config = s3ConfigFromEnv({
      R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com/",
      R2_S3_ACCESS_KEY_ID: " ak ",
      R2_S3_SECRET_ACCESS_KEY: " sk ",
    } as Env);
    expect(config).toEqual({
      endpoint: "https://acct.r2.cloudflarestorage.com",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      bucket: "private-school-media",
    });
  });
});

describe("presignUploadPart", () => {
  it("produces the deterministic SigV4 presigned URL for a fixed date", async () => {
    const url = await presignUploadPart(CONFIG, KEY, "up-123", 2, NOW, 7200);
    const canonicalQuery = [
      "X-Amz-Algorithm=AWS4-HMAC-SHA256",
      `X-Amz-Credential=AKIDEXAMPLE%2F${DATE_STAMP}%2Fauto%2Fs3%2Faws4_request`,
      `X-Amz-Date=${AMZ_DATE}`,
      "X-Amz-Expires=7200",
      "X-Amz-SignedHeaders=host",
      "partNumber=2",
      "uploadId=up-123",
    ].join("&");
    const canonicalRequest = [
      "PUT",
      "/private-school-media/raw/hello-baby-bd2c8285/source.mp4",
      canonicalQuery,
      "host:acct123.r2.cloudflarestorage.com",
      "",
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const expectedUrl =
      `https://acct123.r2.cloudflarestorage.com/private-school-media/${KEY}` +
      `?${canonicalQuery}&X-Amz-Signature=${expectedSignature(canonicalRequest)}`;
    expect(url).toBe(expectedUrl);
    expect(JSON.stringify(url)).not.toContain(CONFIG.secretAccessKey);
  });

  it("rejects out-of-range part numbers", async () => {
    await expect(presignUploadPart(CONFIG, KEY, "up", 0, NOW)).rejects.toThrow("bad_part_number");
    await expect(presignUploadPart(CONFIG, KEY, "up", 10001, NOW)).rejects.toThrow(
      "bad_part_number",
    );
  });
});

describe("signed multipart requests", () => {
  it("creates a multipart upload with the expected Authorization header", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        "<InitiateMultipartUploadResult><UploadId>up-456</UploadId></InitiateMultipartUploadResult>",
        { status: 200 },
      );
    };
    const uploadId = await createMultipartUpload(CONFIG, KEY, NOW, fetchFn);
    expect(uploadId).toBe("up-456");

    expect(capturedUrl).toBe(
      `https://acct123.r2.cloudflarestorage.com/private-school-media/${KEY}?uploads=`,
    );
    expect(capturedInit?.method).toBe("POST");

    const emptyHash = createHash("sha256").update("").digest("hex");
    const canonicalRequest = [
      "POST",
      "/private-school-media/raw/hello-baby-bd2c8285/source.mp4",
      "uploads=",
      `host:acct123.r2.cloudflarestorage.com\nx-amz-content-sha256:${emptyHash}\nx-amz-date:${AMZ_DATE}\n`,
      "host;x-amz-content-sha256;x-amz-date",
      emptyHash,
    ].join("\n");
    const expectedAuth =
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/${DATE_STAMP}/auto/s3/aws4_request, ` +
      `SignedHeaders=host;x-amz-content-sha256;x-amz-date, ` +
      `Signature=${expectedSignature(canonicalRequest)}`;
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(expectedAuth);
    expect(headers["x-amz-date"]).toBe(AMZ_DATE);
  });

  it("completes with quoted, sorted ETags in the XML body", async () => {
    let body = "";
    const fetchFn = async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return new Response("<CompleteMultipartUploadResult/>", { status: 200 });
    };
    await completeMultipartUpload(
      CONFIG,
      KEY,
      "up-789",
      [
        { partNumber: 2, etag: '"quoted-etag"' },
        { partNumber: 1, etag: "bare-etag" },
      ],
      NOW,
      fetchFn,
    );
    expect(body).toBe(
      "<CompleteMultipartUpload>" +
        '<Part><PartNumber>1</PartNumber><ETag>"bare-etag"</ETag></Part>' +
        '<Part><PartNumber>2</PartNumber><ETag>"quoted-etag"</ETag></Part>' +
        "</CompleteMultipartUpload>",
    );
  });

  it("treats a 200 response carrying an embedded <Error> as failure", async () => {
    const fetchFn = async () =>
      new Response("<Error><Code>InvalidPart</Code><Message>bad part</Message></Error>", {
        status: 200,
      });
    await expect(
      completeMultipartUpload(CONFIG, KEY, "up", [{ partNumber: 1, etag: "e" }], NOW, fetchFn),
    ).rejects.toMatchObject({ status: 200, code: "InvalidPart" });
  });

  it("aborts via DELETE and lists parts sorted", async () => {
    const calls: string[] = [];
    const fetchFn = async (url: unknown, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(
        "<ListPartsResult>" +
          '<Part><PartNumber>2</PartNumber><ETag>"b"</ETag><Size>5</Size></Part>' +
          '<Part><PartNumber>1</PartNumber><ETag>"a"</ETag><Size>10</Size></Part>' +
          "</ListPartsResult>",
        { status: 200 },
      );
    };
    await abortMultipartUpload(CONFIG, KEY, "up-1", NOW, fetchFn);
    expect(calls[0]).toContain("DELETE ");
    expect(calls[0]).toContain("uploadId=up-1");

    const parts = await listParts(CONFIG, KEY, "up-1", NOW, fetchFn);
    expect(parts).toEqual([
      { partNumber: 1, etag: '"a"', size: 10 },
      { partNumber: 2, etag: '"b"', size: 5 },
    ]);
  });

  it("normalizeEtag strips one pair of surrounding quotes", () => {
    expect(normalizeEtag('"abc"')).toBe("abc");
    expect(normalizeEtag("abc")).toBe("abc");
    expect(normalizeEtag(' "abc" ')).toBe("abc");
  });
});
