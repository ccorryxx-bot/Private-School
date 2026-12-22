import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const DIR = new URL("../../../db/migrations/", import.meta.url);
const sql = (name: string) => readFileSync(new URL(name, DIR), "utf8");

describe("migration 0022 on a table that already has rows", () => {
  it("keeps saved positions and widens the range", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of readdirSync(DIR).filter((f) => f.endsWith(".sql") && f < "0022").sort()) db.exec(sql(f));
    db.exec(`INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key,
               created_at, logo_right_pct) VALUES ('a', 'a', 1, 10, 1, 1, 'f', 'b', 1, 12)`);
    db.exec(sql("0022_logo_right_100.sql"));
    expect(db.prepare("SELECT logo_right_pct AS x FROM videos").get()).toMatchObject({ x: 12 });
    db.exec("UPDATE videos SET logo_right_pct = 100");
    expect(() => db.exec("UPDATE videos SET logo_right_pct = 101")).toThrow();
  });
});
