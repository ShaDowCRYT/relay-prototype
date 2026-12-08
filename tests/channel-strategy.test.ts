import { describe, expect, it } from "vitest";
import {
  chooseChannels,
  DEFAULT_PREFERENCES,
  minuteOfDay,
  minutesUntilQuietEnds,
  type Channel,
  type UserPreferences,
} from "../src/domain/channel-strategy.js";

const SUPPORTED = new Set<Channel>(["push", "email"]);
const prefs = (over: Partial<UserPreferences>): UserPreferences => ({ ...DEFAULT_PREFERENCES, ...over });
// Lagos is UTC+1 all year (no daylight saving), which keeps these times easy to read.
const lagosQuiet = prefs({ quietHoursStart: "22:00", quietHoursEnd: "06:00", timeZone: "Africa/Lagos" });

describe("chooseChannels (Strategy)", () => {
  it("sends every wanted channel that has a provider", () => {
    expect(chooseChannels(DEFAULT_PREFERENCES, new Date("2026-12-08T12:00:00Z"), SUPPORTED)).toEqual({
      sendNow: ["push", "email"],
      deferred: [],
      resumeAt: null,
      unsupported: [],
    });
  });

  it("respects channels the user turned off", () => {
    const plan = chooseChannels(prefs({ push: false }), new Date("2026-12-08T12:00:00Z"), SUPPORTED);
    expect(plan.sendNow).toEqual(["email"]);
  });

  it("returns nothing to send when every channel is off", () => {
    const plan = chooseChannels(prefs({ push: false, email: false }), new Date(), SUPPORTED);
    expect(plan).toMatchObject({ sendNow: [], deferred: [] });
  });

  it("lists wanted channels without a provider as unsupported, not sent", () => {
    const plan = chooseChannels(prefs({ sms: true, whatsapp: true }), new Date("2026-12-08T12:00:00Z"), SUPPORTED);
    expect(plan.sendNow).toEqual(["push", "email"]);
    expect(plan.unsupported).toEqual(["sms", "whatsapp"]);
  });

  it("holds push back during quiet hours in the USER'S time zone, but still sends email", () => {
    // 23:30 UTC is 00:30 in Lagos: inside 22:00-06:00. Quiet ends at 06:00 Lagos = 05:00 UTC.
    const now = new Date("2026-12-08T23:30:00Z");
    expect(chooseChannels(lagosQuiet, now, SUPPORTED)).toEqual({
      sendNow: ["email"],
      deferred: ["push"],
      resumeAt: new Date("2026-12-09T05:00:00Z"),
      unsupported: [],
    });
  });

  it("does not hold anything outside quiet hours", () => {
    // 20:30 UTC is 21:30 in Lagos: half an hour before quiet hours start.
    const plan = chooseChannels(lagosQuiet, new Date("2026-12-08T20:30:00Z"), SUPPORTED);
    expect(plan).toMatchObject({ sendNow: ["push", "email"], deferred: [], resumeAt: null });
  });

  it("uses the user's time zone, not the server's: the same instant is quiet in Lagos but not in UTC", () => {
    const now = new Date("2026-12-08T21:30:00Z"); // 22:30 Lagos, 21:30 UTC
    expect(chooseChannels(lagosQuiet, now, SUPPORTED).deferred).toEqual(["push"]);
    expect(chooseChannels({ ...lagosQuiet, timeZone: "UTC" }, now, SUPPORTED).deferred).toEqual([]);
  });
});

describe("quiet hours maths", () => {
  it("handles a window that crosses midnight, at both edges", () => {
    const at = (iso: string) => minutesUntilQuietEnds(lagosQuiet, new Date(iso));
    expect(at("2026-12-08T20:59:00Z")).toBeNull(); // 21:59 Lagos: not yet
    expect(at("2026-12-08T21:00:00Z")).toBe(8 * 60); // 22:00 Lagos: starts, 8 h left
    expect(at("2026-12-09T04:59:00Z")).toBe(1); // 05:59 Lagos: 1 min left
    expect(at("2026-12-09T05:00:00Z")).toBeNull(); // 06:00 Lagos: over
  });

  it("handles a same-day window (13:00-14:00)", () => {
    const lunch = prefs({ quietHoursStart: "13:00:00", quietHoursEnd: "14:00:00" });
    expect(minutesUntilQuietEnds(lunch, new Date("2026-12-08T13:15:00Z"))).toBe(45);
    expect(minutesUntilQuietEnds(lunch, new Date("2026-12-08T14:00:00Z"))).toBeNull();
  });

  it("treats start == end as no quiet hours", () => {
    expect(minutesUntilQuietEnds(prefs({ quietHoursStart: "08:00", quietHoursEnd: "08:00" }), new Date())).toBeNull();
  });

  it("falls back to UTC for an unknown time zone instead of crashing", () => {
    expect(minuteOfDay(new Date("2026-12-08T10:30:00Z"), "Mars/Olympus_Mons")).toBe(10 * 60 + 30);
  });
});
