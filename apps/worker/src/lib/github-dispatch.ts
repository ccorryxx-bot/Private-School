import type { Env } from "../env";

/** workflow_dispatch endpoint for the video processor (process-videos.yml). */
export const PROCESS_VIDEOS_DISPATCH_URL =
  "https://api.github.com/repos/ccorryxx-bot/Private-School/actions/workflows/process-videos.yml/dispatches";

/**
 * Fires a `workflow_dispatch` (ref `main`) so GitHub Actions picks up a newly
 * queued upload job within seconds instead of waiting for the 2h cron backstop.
 *
 * Fire-and-forget from the caller's perspective: this never throws. A missing
 * token skips silently (one log line) so the Worker is safe to deploy before
 * the PAT exists; network failures and non-204 responses are logged by status
 * only and swallowed. The token is never logged or returned.
 *
 * No `waitUntil` plumbing exists in this codebase (handlers take req/env/now
 * only), so callers await this helper: the upload-complete request is a rare
 * admin action and the dispatch latency is negligible next to the multipart
 * complete + HEAD check that precedes it. A detached promise without
 * `waitUntil` could be cancelled when the response is returned.
 */
export async function dispatchProcessPendingWorkflow(
  env: Pick<Env, "GITHUB_DISPATCH_TOKEN">,
): Promise<boolean> {
  const token = env.GITHUB_DISPATCH_TOKEN?.trim();
  if (!token) {
    console.log("github_dispatch_skipped: GITHUB_DISPATCH_TOKEN unset");
    return false;
  }

  try {
    const res = await fetch(PROCESS_VIDEOS_DISPATCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    if (res.status !== 204) {
      console.error("github_dispatch_failed", res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      "github_dispatch_failed",
      err instanceof Error ? err.message.slice(0, 300) : "unknown",
    );
    return false;
  }
}
