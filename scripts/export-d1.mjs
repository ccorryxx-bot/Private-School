#!/usr/bin/env node
// Phase 7 D1 backup: exports the database to a timestamped .sql file via
// wrangler, refuses to overwrite, and prints size + SHA-256 for the runbook.
//
// Default is a LOCAL export (safe to run anywhere). Production is opt-in:
//   node scripts/export-d1.mjs --remote
// Output: backups/private-school-YYYYMMDD-HHMMSS.sql (backups/ is gitignored —
// exports contain tg ids and txn ids; treat them as sensitive and keep them
// out of git and chat.)
//
// Restore: see docs/runbook.md (restore into a FRESH database first, verify,
// only then consider swapping database_id).

import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = `Usage: node scripts/export-d1.mjs [options]
  --out <path>       Output .sql file (default backups/private-school-<timestamp>.sql)
  --database <name>  D1 database name (default $D1_DATABASE or private-school)
  --remote           Export the PRODUCTION database (explicit opt-in; read-only)
  --local            Export the local dev database (default)
  -h, --help         This help
Refuses to overwrite an existing output file. Prints path, size, sha256.`;

export function timestampForFile(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function defaultOutPath(now = new Date(), dir = "backups") {
  return `${dir}/private-school-${timestampForFile(now)}.sql`;
}

export function parseArgs(argv, env = process.env) {
  const cfg = {
    out: "",
    database: env.D1_DATABASE || "private-school",
    remote: false,
    local: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    if (arg === "-h" || arg === "--help") cfg.help = true;
    else if (arg === "--out") cfg.out = next();
    else if (arg === "--database") cfg.database = next();
    else if (arg === "--remote") cfg.remote = true;
    else if (arg === "--local") cfg.local = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (cfg.remote && cfg.local) {
    throw new Error("--remote and --local are mutually exclusive");
  }
  if (!cfg.out) cfg.out = defaultOutPath();
  cfg.mode = cfg.remote ? "remote" : "local";
  return cfg;
}

/** Refuse-before-spawn guard: the output file must not already exist. */
export function assertOutAvailable(outPath, existsImpl = existsSync) {
  if (existsImpl(outPath)) {
    throw new Error(`refusing to overwrite existing file: ${outPath}`);
  }
}

export function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    const s = createReadStream(path);
    s.on("data", (chunk) => h.update(chunk));
    s.on("error", rej);
    s.on("end", () => res(h.digest("hex")));
  });
}

export function buildExportCommand(cfg, platform = process.platform) {
  const args = [
    "wrangler",
    "d1",
    "export",
    cfg.database,
    "--output",
    cfg.out,
    cfg.remote ? "--remote" : "--local",
  ];
  // Node refuses to spawn .cmd shims without a shell on Windows (EINVAL since
  // the CVE-2024-27980 hardening). Args are script-internal except the
  // owner-supplied database/out values, so shell:true here is contained.
  if (platform === "win32") {
    return { command: "npx.cmd", args, options: { stdio: "inherit", shell: true } };
  }
  return { command: "npx", args, options: { stdio: "inherit", shell: false } };
}

function defaultRunner(cfg) {
  const { command, args, options } = buildExportCommand(cfg);
  const r = spawnSync(command, args, options);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`wrangler d1 export exited with status ${r.status}`);
}

/**
 * Exports via the injected runner (wrangler in production, a fake in tests).
 * Guards run before any spawn; the result carries size + sha256 of the file.
 */
export async function runExport(cfg, { runner = defaultRunner, existsImpl = existsSync } = {}) {
  assertOutAvailable(cfg.out, existsImpl);
  const dir = dirname(cfg.out);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  runner(cfg);
  if (!existsImpl(cfg.out)) {
    throw new Error(`export finished but no file was created at ${cfg.out}`);
  }
  const size = statSync(cfg.out).size;
  const sha256 = await sha256File(cfg.out);
  return { file: resolve(cfg.out), size, sha256, mode: cfg.mode, database: cfg.database };
}

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2));
    if (cfg.help) {
      console.log(USAGE);
      return;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  console.log(JSON.stringify({ mode: cfg.mode, database: cfg.database, out: cfg.out }));
  try {
    const report = await runExport(cfg);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main();
}
