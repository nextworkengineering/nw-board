import { afterEach, expect, test, vi } from "vitest";
import { LAST_WEEK_QUERY, LIVE_QUERY, onTarget, toWau, wauPayload, wauReader } from "../src/wau.ts";

// The panel's days are UTC days, whatever the Pi's zone: run in the Pi's (US Central) to
// show it.
process.env.TZ = "America/Chicago";

/** Thursday 13 August 2026 at `hour` UTC. */
const thursdayAt = (hour: number) => Date.UTC(2026, 7, 13, hour);

// Thursday noon is 5.5 days into the Sat–Fri cycle: a 7000 target expects 5500 by now.
test.each([
  [5500, 7000, "on"],
  [4950, 7000, "on"],
  [4949, 7000, "behind"],
  [3850, 7000, "behind"],
  [3849, 7000, "far-behind"],
  [0, 0, "on"],
])("On Target: %i WUU against a %i target at Thursday noon is %s", (current, target, expected) => {
  expect(onTarget(current, target, thursdayAt(12))).toBe(expected);
});

// Monday noon is 60 of the week's 168 hours: a 10000 target expects ≈ 3571 by now.
test.each([
  [2000, "far-behind"],
  [3300, "on"],
])("On Target: %i WUU against a 10000 target at Monday noon is %s", (current, expected) => {
  expect(onTarget(current, 10000, Date.UTC(2026, 7, 10, 12))).toBe(expected);
});

test("On Target: the pace starts at Saturday 00:00 UTC, so a new week owes nothing", () => {
  expect(onTarget(0, 24400, Date.UTC(2026, 7, 15, 0, 0))).toBe("on");
  // Friday 19:00 Central is that instant in summer: the week has just begun.
  expect(onTarget(0, 24400, new Date(2026, 7, 14, 19).getTime())).toBe("on");
  // Friday at 23:00 UTC owes nearly the whole target.
  expect(onTarget(21000, 24400, Date.UTC(2026, 7, 14, 23))).toBe("behind");
});

test("On Target: a UTC day is 24 hours, even when Central changes its clocks", () => {
  // Sunday 1 November 2026, CDT -> CST: 18:00 UTC is 18 of 24 hours, 1.75 days in.
  // A 7000 target expects 1750 by then, so green from 1575.
  const at = Date.UTC(2026, 10, 1, 18);
  expect(onTarget(1574, 7000, at)).toBe("behind");
  expect(onTarget(1575, 7000, at)).toBe("on");
});

test("the payload: Saturday-first rows, today's index, and the target's derived numbers", () => {
  const live = [4110, 3315, 3352, 2376, 0, 0, 0, 13153];
  const lastWeek = [2967, 3727, 3420, 3312, 2267, 2137, 3895, 21725];
  const at = Date.UTC(2026, 9, 20, 14, 30); // Tuesday
  const value = toWau({ live, lastWeek, target: 24400, activation: 4.5 }, at);

  expect(value).toEqual({
    currentWau: 13153,
    targetWau: 24400,
    targetPercent: 53.9,
    activationPercent: 4.5,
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
    // 3 + 14.5/24 days in: 13153 against 24400 × 3.604 / 7 ≈ 12564.
    onTarget: "on",
  });
  expect(toWau({ live, lastWeek, target: 0, activation: 4.5 }, at).targetPercent).toBe(0);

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
 * the week start), the cached tiles a target and a rate, and the hourly `blocking` warm
 * `warmStatus`. `asked` lists each call by query name or tile refresh mode.
 */
function stubPostHog() {
  const ph = {
    live: [1000, 1001, 1002, 1003, 1004, 900, 0, 5910, THIS_WEEK] as unknown[],
    lastWeek: [900, 901, 902, 903, 904, 1000, 1000, 6510, THIS_WEEK] as unknown[],
    warmStatus: 200,
    /** Tiles whose cache is empty: `force_cache` answers them with a null result. */
    cold: new Set<number>(),
    asked: [] as string[],
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/query/")) {
      const { name } = JSON.parse(init.body as string);
      ph.asked.push(name);
      return Response.json({ results: [name === "board-wuu-live" ? ph.live : ph.lastWeek] });
    }
    const refresh = url.searchParams.get("refresh")!;
    ph.asked.push(refresh);
    const ids = url.searchParams.get("tile_ids")!.split(",").map(Number);
    if (refresh === "blocking") {
      // warmStatus is the hourly warm's (both tiles); a single tile's recompute works.
      if (ids.length > 1 && ph.warmStatus !== 200) return Response.json({ results: [] }, { status: ph.warmStatus });
      ids.forEach((id) => ph.cold.delete(id));
    }
    const value = (id: number) => (ph.cold.has(id) ? null : [[id === 7119740 ? 24400 : "4.5%"]]);
    return Response.json({ results: ids.map((id) => ({ id, insight: { result: value(id) } })) });
  });
  return ph;
}
const asked = (ph: { asked: string[] }, what: string) => ph.asked.filter((call) => call === what).length;
/** Let the warm, which runs in the background, finish. */
const settle = () => new Promise((done) => setTimeout(done, 10));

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

test("a failed warm retries before the hour", async () => {
  const ph = stubPostHog();
  ph.warmStatus = 504;
  let clock = thursdayAt(10);
  const read = wauReader({ token: "t", now: () => clock, onTargetHit: () => {} });
  const readAt = async (minutes: number) => {
    clock = thursdayAt(10) + minutes * 60_000;
    await read();
    await settle();
  };

  await readAt(0);
  expect(asked(ph, "blocking")).toBe(1);
  // Not straight away: one try every 5 minutes at most.
  await readAt(4);
  expect(asked(ph, "blocking")).toBe(1);
  ph.warmStatus = 200;
  await readAt(5);
  expect(asked(ph, "blocking")).toBe(2);
  // A warm that worked buys the hour.
  await readAt(64);
  expect(asked(ph, "blocking")).toBe(2);
  await readAt(65);
  expect(asked(ph, "blocking")).toBe(3);
});

test("a cold tile cache with nothing kept is recomputed rather than leaving no reading", async () => {
  const ph = stubPostHog();
  ph.cold.add(10992630);
  ph.warmStatus = 504; // the warm that would have filled the cache fails
  const read = wauReader({ token: "t", now: () => thursdayAt(10), onTargetHit: () => {} });

  expect((await read()).activationPercent).toBe(4.5);
  // The failed warm, plus the cold tile's own recompute.
  expect(asked(ph, "blocking")).toBe(2);
});
