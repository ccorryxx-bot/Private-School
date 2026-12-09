import assert from "node:assert/strict";
import test from "node:test";
import {
  assertProdAllowed,
  isProdUrl,
  parseArgs,
  parseContentRangeTotal,
  percentile,
  randomRangeStart,
  runLoad,
  summarizeSamples,
} from "./load-range.mjs";

test("parseArgs applies defaults and env fallbacks", () => {
  const cfg = parseArgs([], {
    LOAD_BASE_URL: "http://127.0.0.1:8787/",
    LOAD_VIDEO_ID: "v1",
    LOAD_TOKEN: "tok123",
  });
  assert.equal(cfg.baseUrl, "http://127.0.0.1:8787");
  assert.equal(cfg.videoId, "v1");
  assert.equal(cfg.durationSec, 30);
  assert.equal(cfg.concurrency, 10);
  assert.equal(cfg.rangeSize, 65536);
});

test("parseArgs parses flags and validates ranges", () => {
  const cfg = parseArgs(
    ["--video-id", "abc-1", "--token", "t", "--duration-sec", "5", "--concurrency", "2", "--range-size", "1024"],
    {},
  );
  assert.equal(cfg.durationSec, 5);
  assert.equal(cfg.concurrency, 2);
  assert.throws(() => parseArgs(["--video-id", "v1", "--token", "t", "--concurrency", "0"], {}));
  assert.throws(() => parseArgs(["--video-id", "v1", "--token", "t", "--duration-sec", "9999"], {}));
  assert.throws(() => parseArgs(["--bogus"], {}));
});

test("parseArgs requires video id and token (token value never echoed)", () => {
  assert.throws(() => parseArgs(["--token", "secret-token-value"], {}), /video-id/);
  assert.throws(() => parseArgs(["--video-id", "v1"], {}), /token/);
  try {
    parseArgs(["--video-id", "v1"], {});
    assert.fail("should throw");
  } catch (err) {
    assert.ok(!String(err.message).includes("secret"));
  }
});

test("production targets require --allow-prod", () => {
  assert.equal(isProdUrl("https://private-school-api.ccorryxx.workers.dev"), true);
  assert.equal(isProdUrl("http://127.0.0.1:8787"), false);
  const prod = { baseUrl: "https://x.workers.dev", allowProd: false };
  assert.throws(() => assertProdAllowed(prod), /allow-prod/);
  assertProdAllowed({ ...prod, allowProd: true });
  assertProdAllowed({ baseUrl: "http://127.0.0.1:8787", allowProd: false });
});

test("parseContentRangeTotal extracts totals and rejects junk", () => {
  assert.equal(parseContentRangeTotal("bytes 0-0/12345"), 12345);
  assert.equal(parseContentRangeTotal("bytes */100"), null);
  assert.equal(parseContentRangeTotal("garbage"), null);
  assert.equal(parseContentRangeTotal(undefined), null);
});

test("randomRangeStart stays in bounds at rng extremes", () => {
  assert.equal(randomRangeStart(10000, 1000, () => 0), 0);
  const hi = randomRangeStart(10000, 1000, () => 0.999999);
  assert.ok(hi >= 0 && hi <= 9000);
  assert.equal(randomRangeStart(500, 1000, () => 0.5), 0);
});

test("percentile and summarizeSamples tally a known set", () => {
  const sorted = [10, 20, 30, 40];
  assert.equal(percentile(sorted, 50), 20);
  assert.equal(percentile(sorted, 95), 40);
  assert.equal(percentile([], 50), null);

  const report = summarizeSamples(
    [
      { status: 206, ms: 10, bytes: 100 },
      { status: 206, ms: 20, bytes: 100 },
      { status: 416, ms: 30, bytes: 0 },
      { status: 0, ms: 40, bytes: 0, error: "AbortError" },
    ],
    2,
  );
  assert.deepEqual(report.statusMix, { 206: 2, 416: 1 });
  assert.equal(report.errors, 1);
  assert.equal(report.bytes, 200);
  assert.equal(report.requestsPerSec, 2);
});

test("runLoad probes, hammers Range, and reports with a stub fetch", async () => {
  const seen = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls++;
    seen.push({ url: String(url), range: init?.headers?.Range });
    if (calls === 1) {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "Content-Range": "bytes 0-0/100000" },
      });
    }
    return new Response(new Uint8Array(10), {
      status: 206,
      headers: { "Content-Range": "bytes 0-9/100000" },
    });
  };
  const report = await runLoad(
    {
      baseUrl: "http://127.0.0.1:8787",
      videoId: "v1",
      token: "tok123",
      durationSec: 1,
      concurrency: 2,
      rangeSize: 1024,
      timeoutMs: 5000,
    },
    { fetchImpl, now: (() => { let t = 0; return () => (t += 250); })() },
  );
  assert.equal(report.totalBytes, 100000);
  assert.ok(report.requests >= 1);
  assert.equal(report.statusMix[206], report.requests);
  // Every load URL carries the video path; ranges are well-formed.
  for (const s of seen.slice(1)) {
    assert.ok(s.url.includes("/stream/v1/full?t="));
    assert.match(s.range, /^bytes=\d+-\d+$/);
  }
});

test("runLoad aborts cleanly when the probe has no total (expired token)", async () => {
  const fetchImpl = async () => new Response("nope", { status: 401 });
  await assert.rejects(
    runLoad(
      {
        baseUrl: "http://127.0.0.1:8787",
        videoId: "v1",
        token: "expired",
        durationSec: 1,
        concurrency: 1,
        rangeSize: 1024,
        timeoutMs: 1000,
      },
      { fetchImpl },
    ),
    /probe failed \(HTTP 401,/,
  );
});
