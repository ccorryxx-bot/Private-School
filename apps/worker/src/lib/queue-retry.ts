import type { Env } from "../env";
import { dispatchProcessPendingWorkflow } from "./github-dispatch";

/** A queued job older than this missed (or lost) the dispatch fired when its upload completed. */
export const STALLED_QUEUE_AFTER_SEC = 180;
/**
 * A processing job this recent means a processor run is alive and will drain the
 * queue itself. Longer than the slowest encode seen (~48 min) and shorter than the
 * workflow timeout (5.5h); a processing row older than this is treated as dead.
 */
export const PROCESSING_ALIVE_SEC = 3 * 3600;

export type QueueRetryResult = "idle" | "busy" | "dispatched" | "failed";

/**
 * Cron backstop for the video processor (D36). The upload-complete handler fires a
 * workflow_dispatch, but a refused or lost dispatch used to fall back to GitHub's
 * own 2-hourly schedule, which GitHub ran only every 8-17 hours (a job waited
 * 5h12m). Cloudflare cron is reliable, so the Worker retries the dispatch itself.
 *
 * Fires only when a job has been queued past STALLED_QUEUE_AFTER_SEC AND no
 * processing job is alive, so a healthy run is never doubled up. Never throws.
 */
export async function redispatchStalledQueue(
  env: Pick<Env, "DB" | "GITHUB_DISPATCH_TOKEN">,
  now: number,
): Promise<QueueRetryResult> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM upload_jobs WHERE status = 'queued' AND updated_at <= ?1) AS stalled,
       (SELECT COUNT(*) FROM upload_jobs WHERE status = 'processing' AND updated_at > ?2) AS alive`,
  )
    .bind(now - STALLED_QUEUE_AFTER_SEC, now - PROCESSING_ALIVE_SEC)
    .first<{ stalled: number; alive: number }>();
  if (!row || row.stalled === 0) return "idle";
  if (row.alive > 0) return "busy";
  return (await dispatchProcessPendingWorkflow(env)) ? "dispatched" : "failed";
}
