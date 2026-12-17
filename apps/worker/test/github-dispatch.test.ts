import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchProcessPendingWorkflow,
  GITHUB_USER_AGENT,
  PROCESS_VIDEOS_DISPATCH_URL,
} from "../src/lib/github-dispatch";

const env = { GITHUB_DISPATCH_TOKEN: "t0ken" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("dispatchProcessPendingWorkflow", () => {
  it("sends a User-Agent (GitHub rejects requests without one with a plain-text 403)", async () => {
    let init: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_url: unknown, i?: RequestInit) => {
      init = i;
      return new Response(null, { status: 204 });
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await dispatchProcessPendingWorkflow(env)).toBe(true);

    const headers = new Headers(init?.headers);
    expect(headers.get("user-agent")).toBe(GITHUB_USER_AGENT);
    expect(headers.get("authorization")).toBe("Bearer t0ken");
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ ref: "main" }));
  });

  it("targets the process-videos workflow dispatch endpoint", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      urls.push(String(url));
      return new Response(null, { status: 204 });
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await dispatchProcessPendingWorkflow(env);
    expect(urls).toEqual([PROCESS_VIDEOS_DISPATCH_URL]);
  });

  it("logs a plain-text (non-JSON) refusal body instead of an empty message", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response("Request forbidden by administrative rules.", { status: 403 }),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await dispatchProcessPendingWorkflow(env)).toBe(false);
    const line = errors.mock.calls[0]!.join(" ");
    expect(line).toContain("403");
    expect(line).toContain("Request forbidden by administrative rules.");
    expect(line).not.toContain("t0ken");
  });

  it("logs the JSON message and the permission GitHub says it needed", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), {
          status: 403,
          headers: { "x-accepted-github-permissions": "actions=write" },
        }),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await dispatchProcessPendingWorkflow(env)).toBe(false);
    const line = errors.mock.calls[0]!.join(" ");
    expect(line).toContain("Resource not accessible by personal access token");
    expect(line).toContain("actions=write");
  });

  it("skips without a token and never calls fetch", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await dispatchProcessPendingWorkflow({ GITHUB_DISPATCH_TOKEN: undefined })).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});
