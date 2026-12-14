import { afterEach, expect, test, vi } from "vitest";
import { LAST_WEEK_QUERY, LIVE_QUERY, toWau, wauPayload, wauReader } from "../src/wau.ts";

// The panel's days are UTC days, whatever the Pi's zone: run in the Pi's (US Central) to
// show it.
process.env.TZ = "America/Chicago";

/** Thursday 13 August 2026 at `hour` UTC. */
const thursdayAt = (hour: number) => Date.UTC(2026, 7, 13, hour);

test("the payload: Saturday-first rows and today's index", () => {
  const live = [4110, 3315, 3352, 2376, 0, 0, 0, 13153];
  const lastWeek = [2967, 3727, 3420, 3312, 2267, 2137, 3895, 21725];
  const at = Date.UTC(2026, 9, 20, 14, 30); // Tuesday
  const value = toWau({ live, lastWeek }, at);

  expect(value).toEqual({
    currentWau: 13153,
    daily: [
      { day: 1, label: "Saturday", current: 4110, previous: 2967 },
      { day: 2, label: "Sunday", current: 3315, previous: 3727 },
      { day: 3, label: "Monday", current: 3352, previous: 3420 },
      { day: 4, label: "Tuesday", current: 2376, previous: 3312 },
      { day: 5, label: "Wednesday", current: 0, previous: 2267 },
      { day: 6, label: "Thursday", current: 0, previous: 2137 },
      { day: 7, label: "Friday", current: 0, previous: 3895 },
    ],
    today: 3,
  });

  const fetchedAt = new Date(at).toISOString();
  expect(wauPayload({ value, fetchedAt, stale: true })).toEqual({ fetchedAt, ...value, stale: true });
  expect(wauPayload(undefined)).toBeNull();
});

test("the queries count UTC days, with the pageview filter beside the bot check", () => {
  for (const sql of [LIVE_QUERY, LAST_WEEK_QUERY]) {
    expect(sql).toContain("toStartOfDay(toTimeZone(now(), 'UTC')) AS today_utc");
    expect(sql).toContain("(toDayOfWeek(toTimeZone(min(timestamp), 'UTC')) + 1) % 7 AS day");
    expect(sql).toMatch(/WHERE event = '\$pageview'\n(.*\n){2}\s+AND NOT \(coalesce\(properties\.\$virt_is_bot, false\)/);
    expect(sql).toContain("AND properties.$timezone = 'Asia/Shanghai')\n      OR (properties.$os = 'Linux'");
    expect(sql).toContain("AND properties.$viewport_width = 945 AND properties.$viewport_height = 939))\n  GROUP BY person_id");
  }
  expect(LIVE_QUERY).toContain("AND timestamp >= week_start\n    AND timestamp <= now()");
  expect(LAST_WEEK_QUERY).toContain("week_start - toIntervalDay(7) AS last_week_start\nSELECT");
  expect(LAST_WEEK_QUERY).toContain("AND timestamp >= last_week_start\n    AND timestamp < week_start");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const THIS_WEEK = "2026-08-08T00:00:00Z";
const WEEK_BEFORE = "2026-08-01T00:00:00Z";

/**
 * A stub PostHog behind `fetch`: the queries answer `live` / `lastWeek` (8 counts, then
 * the week start). `asked` lists each call by query name.
 */
function stubPostHog() {
  const ph = {
    live: [1000, 1001, 1002, 1003, 1004, 900, 0, 5910, THIS_WEEK] as unknown[],
    lastWeek: [900, 901, 902, 903, 904, 1000, 1000, 6510, THIS_WEEK] as unknown[],
    asked: [] as string[],
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    const { name } = JSON.parse(init.body as string);
    ph.asked.push(name);
    return Response.json({ results: [name === "board-wuu-live" ? ph.live : ph.lastWeek] });
  });
  return ph;
}
const asked = (ph: { asked: string[] }, what: string) => ph.asked.filter((call) => call === what).length;

test("a last-week row from another week is dropped", async () => {
  const ph = stubPostHog();
  // Read just after Saturday 00:00 UTC, with its last-week query run just before it.
  ph.lastWeek = [...ph.lastWeek.slice(0, 8), WEEK_BEFORE];
  const read = wauReader({ token: "t", now: () => thursdayAt(10), onTargetHit: () => {} });

  await expect(read()).rejects.toThrow("not the live week's");
  // Nothing was kept: the next read asks for last week again, and this time it matches.
  ph.lastWeek = [...ph.lastWeek.slice(0, 8), THIS_WEEK];
  expect((await read()).daily[5]).toMatchObject({ current: 900, previous: 1000 });
  expect(asked(ph, "board-wuu-last-week")).toBe(2);
  // Kept for the rest of the day now.
  await read();
  expect(asked(ph, "board-wuu-last-week")).toBe(2);
});
