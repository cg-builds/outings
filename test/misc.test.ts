import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { htmlToText, parseCost } from "../src/events/text.ts";
import { monthsInWindow, windowEndDate, zonedToUtc } from "../src/events/time.ts";
import { installScript } from "../src/schedule/windows.ts";
import { acquireLock, LockHeldError } from "../src/sync/lock.ts";

describe("parseCost", () => {
  it.each([
    ["Free!", "free", null],
    ["Free! Registration required.", "free", null],
    ["Included with museum admission!", "with_admission", null],
    ["$29", "amount", 2900],
    ["$12.50 per child", "amount", 1250],
    ["$12 Adults; $10 seniors/students; $2 children ages 3 to 12.", null, null],
    ["Call for prices", null, null],
  ])("%s", (text, type, cents) => {
    expect(parseCost(text)).toEqual({ cost_type: type, cost_amount_cents: cents });
  });

  it("keeps null for no text", () => {
    expect(parseCost(null)).toEqual({ cost_type: null, cost_amount_cents: null });
  });
});

describe("htmlToText", () => {
  it("strips tags, decodes entities and keeps paragraphs", () => {
    expect(htmlToText("<p>Toddler &#038; Me</p><p>Line&nbsp;two<br>three</p>")).toBe(
      "Toddler & Me\n\nLine two\nthree",
    );
    expect(htmlToText("   ")).toBeNull();
  });
});

describe("time helpers", () => {
  it("converts New York wall time to UTC across daylight saving", () => {
    expect(zonedToUtc("2026-12-09", "10:30:00", "America/New_York")).toBe(
      "2026-12-09T15:30:00.000Z",
    );
    expect(zonedToUtc("2026-07-04", "10:30", "America/New_York")).toBe("2026-07-04T14:30:00.000Z");
  });

  it("lists months in the window across a year end", () => {
    expect(monthsInWindow("2026-12-09", 2)).toEqual([
      { year: 2026, month: 12 },
      { year: 2027, month: 1 },
      { year: 2027, month: 2 },
    ]);
    expect(windowEndDate("2026-12-09", 2)).toBe("2027-02-28");
  });
});

describe("sync lock", () => {
  it("blocks a second run and frees on release", () => {
    const file = join(mkdtempSync(join(tmpdir(), "outings-lock-")), "sync.lock");
    const release = acquireLock(file);
    expect(() => acquireLock(file)).toThrow(LockHeldError);
    release();
    expect(existsSync(file)).toBe(false);
    acquireLock(file)();
  });

  it("replaces a stale lock left by a crashed run", () => {
    const file = join(mkdtempSync(join(tmpdir(), "outings-lock-")), "sync.lock");
    writeFileSync(file, JSON.stringify({ pid: process.pid, at: "2020-01-01T00:00:00.000Z" }));
    const release = acquireLock(file);
    release();
  });
});

describe("scheduled task script", () => {
  it("has daily and logon triggers, catch-up on missed starts, and quotes paths", () => {
    const script = installScript({
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\Projects\\Kid's & Outings\\src\\cli.ts",
      workingDir: "C:\\Projects\\Kid's & Outings",
      time: "06:30",
    });
    expect(script).toContain("New-ScheduledTaskTrigger -Daily -At '06:30'");
    expect(script).toContain("New-ScheduledTaskTrigger -AtLogOn");
    expect(script).toContain("-StartWhenAvailable");
    // A headless console host runs node, so no window flashes up.
    expect(script).toContain("-Execute 'C:\\Windows\\System32\\conhost.exe'");
    expect(script).toContain('--headless "C:\\Program Files\\nodejs\\node.exe"');
    expect(script).toContain("-WorkingDirectory 'C:\\Projects\\Kid''s & Outings'");
    expect(script).toContain(
      "\"C:\\Projects\\Kid''s & Outings\\src\\cli.ts\" catch-up --trigger scheduled",
    );
  });
});

describe("entities in source text", () => {
  it("decodes double-escaped entities and keeps text as text", async () => {
    const { htmlToText } = await import("../src/events/text.ts");
    expect(htmlToText("Required! &amp;nbsp; Sign up")).toBe("Required! Sign up");
    expect(htmlToText("Tea &amp;amp; cake")).toBe("Tea & cake");
    expect(htmlToText("It&#8217;s &amp;#8220;fun&amp;#8221;")).toBe("It’s “fun”");
    expect(htmlToText("&amp;lt;b&amp;gt;")).toBe("<b>");
  });
});
