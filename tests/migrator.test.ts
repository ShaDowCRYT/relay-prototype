import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, MigrationError, pendingMigrations } from "../src/db/migrator.js";

describe("pendingMigrations", () => {
  it("returns files that have not run, in filename order", () => {
    const files = ["0003_c.sql", "0001_a.sql", "0002_b.sql"];
    expect(pendingMigrations(files, new Set(["0001_a.sql"]))).toEqual(["0002_b.sql", "0003_c.sql"]);
  });

  it("returns nothing when every file has run", () => {
    expect(pendingMigrations(["0001_a.sql"], new Set(["0001_a.sql"]))).toEqual([]);
  });

  it("ignores non-SQL files", () => {
    expect(pendingMigrations(["README.md", "0001_a.sql"], new Set())).toEqual(["0001_a.sql"]);
  });

  it("rejects a badly named SQL file instead of silently skipping it", () => {
    expect(() => pendingMigrations(["create_users.sql"], new Set())).toThrow(MigrationError);
  });
});

describe("migration files", () => {
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith(".sql"));

  it("are all validly named and numbered without gaps", () => {
    const ordered = pendingMigrations(files, new Set());
    expect(ordered).toHaveLength(10);
    ordered.forEach((file, i) => expect(file.startsWith(String(i + 1).padStart(4, "0"))).toBe(true));
  });

  it("have a comment line directly above every CREATE INDEX", () => {
    for (const file of files) {
      const lines = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (/^\s*CREATE (UNIQUE )?INDEX/i.test(line)) {
          expect(lines[i - 1]?.trim().startsWith("--"), `${file}:${i + 1}`).toBe(true);
        }
      });
    }
  });
});
