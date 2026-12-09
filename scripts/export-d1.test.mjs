import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertOutAvailable,
  buildExportCommand,
  defaultOutPath,
  parseArgs,
  runExport,
  sha256File,
  timestampForFile,
} from "./export-d1.mjs";

const HELLO_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

test("timestampForFile and defaultOutPath format from a fixed date", () => {
  const d = new Date(2026, 11, 9, 22, 55, 19);
  assert.equal(timestampForFile(d), "20261209-225519");
  assert.equal(defaultOutPath(d), "backups/private-school-20261209-225519.sql");
});

test("parseArgs defaults to local, honors --remote, rejects conflicts and junk", () => {
  const local = parseArgs([], {});
  assert.equal(local.mode, "local");
  assert.equal(local.database, "private-school");
  assert.match(local.out, /^backups\/private-school-\d{8}-\d{6}\.sql$/);

  const remote = parseArgs(["--remote", "--out", "x.sql", "--database", "db2"], {});
  assert.equal(remote.mode, "remote");
  assert.equal(remote.out, "x.sql");
  assert.equal(remote.database, "db2");

  assert.throws(() => parseArgs(["--remote", "--local"], {}), /mutually exclusive/);
  assert.throws(() => parseArgs(["--nope"], {}), /unknown argument/);
  assert.throws(() => parseArgs(["--out"], {}), /missing value/);
});

test("buildExportCommand shapes wrangler args for both platforms", () => {
  const cfg = { database: "private-school", out: "backups/x.sql", remote: true };
  const win = buildExportCommand(cfg, "win32");
  assert.equal(win.command, "npx.cmd");
  assert.equal(win.options.shell, true);
  assert.deepEqual(win.args, [
    "wrangler", "d1", "export", "private-school", "--output", "backups/x.sql", "--remote",
  ]);
  const posix = buildExportCommand({ ...cfg, remote: false }, "linux");
  assert.equal(posix.command, "npx");
  assert.equal(posix.options.shell, false);
  assert.equal(posix.args[posix.args.length - 1], "--local");
});

test("assertOutAvailable refuses existing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "export-d1-"));
  try {
    const existing = join(dir, "already.sql");
    writeFileSync(existing, "-- old backup");
    assert.throws(() => assertOutAvailable(existing), /refusing to overwrite/);
    assertOutAvailable(join(dir, "fresh.sql")); // must not throw
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sha256File matches the known digest of 'hello'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-d1-"));
  try {
    const f = join(dir, "hello.txt");
    writeFileSync(f, "hello");
    assert.equal(await sha256File(f), HELLO_SHA256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runExport refuses overwrite before invoking the runner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-d1-"));
  try {
    const out = join(dir, "taken.sql");
    writeFileSync(out, "keep me");
    let ran = false;
    await assert.rejects(
      runExport(
        { out, database: "db", mode: "local" },
        {
          runner: () => {
            ran = true;
          },
        },
      ),
      /refusing to overwrite/,
    );
    assert.equal(ran, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runExport writes via runner and reports size + sha256", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-d1-"));
  try {
    const out = join(dir, "nested", "backup.sql");
    const report = await runExport(
      { out, database: "private-school", mode: "remote" },
      {
        runner: (cfg) => {
          assert.equal(cfg.mode, "remote");
          writeFileSync(cfg.out, "hello");
        },
      },
    );
    assert.equal(report.size, 5);
    assert.equal(report.sha256, HELLO_SHA256);
    assert.equal(report.mode, "remote");
    assert.equal(report.file, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runExport surfaces runner failure and missing output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-d1-"));
  try {
    await assert.rejects(
      runExport(
        { out: join(dir, "a.sql"), database: "db", mode: "local" },
        {
          runner: () => {
            throw new Error("wrangler exploded");
          },
        },
      ),
      /wrangler exploded/,
    );
    await assert.rejects(
      runExport(
        { out: join(dir, "b.sql"), database: "db", mode: "local" },
        { runner: () => {} },
      ),
      /no file was created/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
