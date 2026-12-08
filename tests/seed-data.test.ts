import { describe, expect, it } from "vitest";
import { buildSeedPreference, buildSeedPreferences, seedUserId } from "../src/db/seed-data.js";

describe("seed data", () => {
  const prefs = buildSeedPreferences();

  it("creates 1,000 users with unique IDs", () => {
    expect(prefs).toHaveLength(1000);
    expect(new Set(prefs.map((p) => p.userId)).size).toBe(1000);
    expect(prefs[0]?.userId).toBe("user-0001");
    expect(prefs[999]?.userId).toBe("user-1000");
  });

  it("has the expected mix of preferences", () => {
    const count = (test: (p: (typeof prefs)[number]) => boolean) => prefs.filter(test).length;
    expect(count((p) => !p.push && !p.email)).toBe(20); // every 50th user
    expect(count((p) => p.push && !p.email)).toBe(100);
    expect(count((p) => !p.push && p.email)).toBe(100);
    expect(count((p) => p.quietHoursStart !== null)).toBe(100);
    expect(count((p) => p.sms || p.whatsapp)).toBe(0);
  });

  it("always sets both quiet-hour ends together (matches the database CHECK)", () => {
    for (const p of prefs) {
      expect(p.quietHoursStart === null).toBe(p.quietHoursEnd === null);
    }
  });

  it("is deterministic", () => {
    expect(buildSeedPreference(13)).toEqual(buildSeedPreference(13));
    expect(seedUserId(7)).toBe("user-0007");
  });
});
