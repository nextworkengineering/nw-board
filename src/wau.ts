import { cycleDay, utcDayKey, utcNextMidnight, utcStartOfDay } from "./clock.ts";
import type { Reading } from "./monitor.ts";
import { limitedText, retryAfterMs } from "./upstream.ts";

/**
 * WUU: the WUU panel's numbers, one read of PostHog for a Monitor to run once a minute,
 * with today's Target Hit and the On Target light judged on each reading. A day is a UTC
 * day on both ends, the same days as PostHog's project and its dashboards: the queries
 * count in UTC, and src/clock.ts's UTC helpers pick today's row. So the board's day
 * starts at 7pm Central the evening before in summer (CDT) and 6pm in winter (CST).
 */

const PROJECT = 196853;
const DASHBOARD = 1468050;
// Dashboard tile ids, not insight ids. The target is a constant SELECT, so it costs
// nothing to read; the activation rate is PostHog's slow query, read from its cache.
const TARGET_TILE = 7119740;
const ACTIVATION_TILE = 10992630;
const HOUR_MS = 60 * 60 * 1000;

/** Row labels, indexed like the queries and `cycleDay`: Saturday=0 … Friday=6. */
export const DAYS = ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

/**
 * One row of 8 counts: new persons per UTC day of a Sat–Fri week (each person
 * counted on the day of their first pageview), then the week's distinct persons. One
 * row rather than a GROUP BY day, so a day with nobody new is a 0 and not a gap.
 * The bot check is the dashboard's: PostHog's `$virt_is_bot` plus the scraper
 * fingerprints marketing excludes by hand because custom bot rules can't match them
 * (window sizes); keep the two in step when they edit it.
 * `event` sits in the same WHERE as the bot check, so ClickHouse prunes on its sort
 * key and reads the week's pageviews, not every event of the week. A ninth column
 * names the current week by its start, in both queries, so a live and a last-week row
 * read on either side of Saturday 00:00 UTC can be told apart.
 */
const perDay = (since: string, until: string, extra = "") => `WITH
  toStartOfDay(toTimeZone(now(), 'UTC')) AS today_utc,
  today_utc - toIntervalDay((toDayOfWeek(today_utc) + 1) % 7) AS week_start${extra}
SELECT
  countIf(day = 0) AS sat,
  countIf(day = 1) AS sun,
  countIf(day = 2) AS mon,
  countIf(day = 3) AS tue,
  countIf(day = 4) AS wed,
  countIf(day = 5) AS thu,
  countIf(day = 6) AS fri,
  count() AS total,
  week_start
FROM (
  SELECT (toDayOfWeek(toTimeZone(min(timestamp), 'UTC')) + 1) % 7 AS day
  FROM events
  WHERE event = '$pageview'
    AND timestamp >= ${since}
    AND timestamp ${until}
    AND NOT (coalesce(properties.$virt_is_bot, false)
      OR (properties.$os = 'Linux' AND properties.$browser = 'Chrome'
        AND properties.$screen_width = 1365 AND properties.$screen_height = 768
        AND properties.$timezone = 'Asia/Shanghai')
      OR (properties.$os = 'Linux' AND properties.$browser = 'Chrome'
        AND properties.$screen_width = 1920 AND properties.$screen_height = 1080
        AND ((properties.$viewport_width = 1919 AND properties.$viewport_height = 992)
          OR (properties.$viewport_width = 1920 AND properties.$viewport_height = 993)))
      OR (properties.$os = 'Mac OS X' AND properties.$browser = 'Chrome'
        AND properties.$screen_width = 1440 AND properties.$screen_height = 900
        AND properties.$viewport_width = 945 AND properties.$viewport_height = 939))
  GROUP BY person_id
)`;
/** This week so far: read every minute. */
export const LIVE_QUERY = perDay("week_start", "<= now()");
/** Last week, whole: read once per UTC day. */
export const LAST_WEEK_QUERY = perDay(
  "last_week_start",
  "< week_start",
  ",\n  week_start - toIntervalDay(7) AS last_week_start",
);

export type OnTarget = "on" | "behind" | "far-behind";
export type WauRow = { day: number; label: string; current: number; previous: number };
export type Wau = {
  currentWau: number;
  targetWau: number;
  targetPercent: number;
  activationPercent: number;
  daily: WauRow[];
  /** Index of today's row (Saturday=0 … Friday=6). */
  today: number;
  onTarget: OnTarget;
};

/**
 * On pace for the weekly target at `at`? The pace is flat, target ÷ 168 an hour since
 * Saturday 00:00 UTC (Friday 7pm Central in summer, 6pm in winter), computed as days into
 * the Sat–Fri cycle ÷ 7: the week-to-date WUU should be target × elapsed / 7.
 * Green from 90% of that, yellow from 70%, red below.
 * ponytail: just after Saturday 00:00 UTC `expected` is tiny, so the light swings on a
 * handful of users (or ingestion lag); add a grace window if anyone watches then.
 */
export function onTarget(currentWau: number, targetWau: number, at: number): OnTarget {
  const day = utcStartOfDay(at);
  const elapsed = cycleDay(at) + (at - day) / (utcNextMidnight(at) - day);
  const expected = (targetWau * elapsed) / 7;
  if (expected <= 0) return "on";
  const ratio = currentWau / expected;
  return ratio >= 0.9 ? "on" : ratio >= 0.7 ? "behind" : "far-behind";
}

/**
 * The panel's value from one read, judged at `at`. `live` and `lastWeek` are the
 * queries' rows. The daily target and % of target the dashboard tiles compute from
 * the one target number are computed here from it the same way.
 */
export function toWau(
  { live, lastWeek, target, activation }: { live: number[]; lastWeek: number[]; target: number; activation: number },
  at: number,
): Wau {
  const currentWau = live[7];
  return {
    currentWau,
    targetWau: target,
    // Tile 7122309's round(wau * 100.0 / target, 1).
    targetPercent: target > 0 ? Math.round((currentWau * 1000) / target) / 10 : 0,
    activationPercent: activation,
    daily: DAYS.map((label, day) => ({
      day: day + 1,
      label,
      current: live[day],
      previous: lastWeek[day],
    })),
    today: cycleDay(at),
    onTarget: onTarget(currentWau, target, at),
  };
}

/** What a push, the snapshot and /wau.json carry: the reading, flattened; null before the first. */
export const wauPayload = (reading: Reading<Wau> | undefined) =>
  reading ? { fetchedAt: reading.fetchedAt, ...reading.value, stale: reading.stale } : null;

/**
 * The reader. Every read runs the live query; last week's row is read once per UTC
 * day (the first read of a day, so Saturday's moves on with the week), and a read whose
 * two rows count different weeks is dropped. The target tile is read hourly and the
 * activation tile every 15 minutes, both from PostHog's cache (`force_cache`), and each
 * keeps its last good value through a failed read. A tile with no value yet whose
 * cache comes back empty is recomputed (`blocking`) on the spot; with no target or
 * activation read yet there is no reading. One `blocking` recompute of those two tiles an hour keeps
 * that cache warm (a failed one is tried again after 5 minutes), never more than one
 * at a time.
 *
 * A 429 from any call fails the whole read with its Retry-After, so the Monitor backs
 * off and keeps the last good reading.
 *
 * Target Hit: today's row beating the same weekday last week, judged on each reading.
 * Crossing only, so a boot that is already ahead stays quiet, and at most once per
 * UTC day; a reading from an earlier day counts as behind, so the day's first one
 * can cross. `onTargetHit` is told today's row.
 * ponytail: a crossing while the server is down is missed, and a restart forgets the
 * day was celebrated; persist it if a second hit the same day matters.
 */
export function wauReader({
  token,
  base = "https://us.posthog.com",
  // PostHog lets a queued query wait up to 30 s before it runs.
  timeoutMs = 30_000,
  now,
  onTargetHit,
}: {
  token: string;
  /** Root of the PostHog API; tests point this at a stub. */
  base?: string;
  /** How long a query or tile read waits. */
  timeoutMs?: number;
  now: () => number;
  onTargetHit: (row: WauRow) => void;
}) {
  const call = async (path: string, init: RequestInit = {}, waitMs = timeoutMs) => {
    const response = await fetch(new URL(`/api/projects/${PROJECT}${path}`, base), {
      ...init,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...init.headers },
      signal: AbortSignal.timeout(waitMs),
    });
    if (response.status === 429)
      throw Object.assign(new Error("PostHog returned 429"), {
        limited: true,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
      });
    if (!response.ok) throw new Error(`PostHog returned ${response.status}`);
    return JSON.parse(await limitedText(response, "PostHog response exceeds 1 MiB"));
  };

  /** A query's 8 counts, and the week (its start, as PostHog wrote it) they belong to. */
  const query = async (name: string, sql: string) => {
    const body = await call("/query/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // force_blocking: plain `blocking` answers from PostHog's cache while it deems
      // that fresh, which a once-a-minute read would mostly just re-read.
      body: JSON.stringify({ query: { kind: "HogQLQuery", query: sql }, refresh: "force_blocking", name }),
    });
    const row = body?.results?.[0];
    // Both queries name their week, so a row without one is not the query's answer.
    const counts = Array.isArray(row) && row.length === 9 && typeof row[8] === "string" ? row.slice(0, 8) : [];
    if (counts.length !== 8 || !counts.every((n) => Number.isFinite(n) && n >= 0))
      throw new Error(`PostHog ${name} is not one row of 8 counts and its week`);
    return { counts: counts as number[], week: row[8] as string };
  };

  const tiles = (ids: number[], refresh: string, waitMs?: number) =>
    call(
      `/dashboards/${DASHBOARD}/run_insights/?tile_ids=${ids.join(",")}&output_format=json&refresh=${refresh}`,
      {},
      waitMs,
    );

  /** A tile's number ("4.5%" reads as 4.5), read every `everyMs`, the last good one kept. */
  const tile = (id: number, everyMs: number) => {
    let value: number | undefined;
    let readAt = -Infinity;
    return async () => {
      // abs: a clock stepped back reads again rather than waiting to catch up.
      if (Math.abs(now() - readAt) < everyMs) return value;
      const read = async (refresh: string, waitMs?: number) => {
        const payload = await tiles([id], refresh, waitMs);
        const list = Array.isArray(payload) ? payload : payload?.results;
        return list?.find?.((item: any) => item?.id === id)?.insight?.result?.[0]?.[0];
      };
      try {
        let raw = await read("force_cache");
        // A cold cache with no last good value would blank the panel until the warm
        // lands (seen after a restart), so recompute this tile and wait for it.
        if (raw == null && value === undefined) raw = await read("blocking", 5 * 60_000);
        const parsed = typeof raw === "string" ? Number(raw.replace(/%$/, "")) : raw;
        if (typeof parsed !== "number" || !Number.isFinite(parsed))
          throw new Error(`PostHog tile ${id} is not numeric`);
        value = parsed;
        readAt = now();
      } catch (error) {
        if ((error as { limited?: boolean }).limited) throw error;
        console.warn(`WUU tile ${id} unavailable${value === undefined ? "" : ", keeping the last good value"}: ${error}`);
      }
      return value;
    };
  };
  const target = tile(TARGET_TILE, HOUR_MS);
  const activation = tile(ACTIVATION_TILE, 15 * 60 * 1000);

  let warming = false;
  // Only a warm that worked buys the hour. A failed or timed-out one is tried again
  // after 5 minutes, so a cold cache at boot isn't left without a target or rate.
  let warmedAt = -Infinity;
  let triedAt = -Infinity;
  const warm = () => {
    const at = now();
    if (warming || Math.abs(at - warmedAt) < HOUR_MS || Math.abs(at - triedAt) < 5 * 60_000) return;
    warming = true;
    triedAt = at;
    // In the background: a recompute can outlast any read, and the cache it fills is
    // what the next force_cache reads see.
    tiles([TARGET_TILE, ACTIVATION_TILE], "blocking", 5 * 60_000)
      .then(() => (warmedAt = at))
      .catch((error) => console.warn(`WUU tile refresh failed: ${error}`))
      .finally(() => (warming = false));
  };

  let lastWeek: { key: string; previous: { counts: number[]; week: string } } | undefined;
  let last: { key: string; ahead: boolean } | undefined;
  let celebratedOn = "";

  return async (): Promise<Wau> => {
    // One instant for the whole read: today's row, last week's day and the pace all
    // agree even when the calls straddle UTC midnight.
    const at = now();
    const key = utcDayKey(at);
    warm();
    const [{ counts: live, week }, previous, targetWau, activationPercent] = await Promise.all([
      query("board-wuu-live", LIVE_QUERY),
      lastWeek?.key === key ? lastWeek.previous : query("board-wuu-last-week", LAST_WEEK_QUERY),
      target(),
      activation(),
    ]);
    if (targetWau === undefined || activationPercent === undefined)
      throw new Error("no WUU target or activation rate read yet");
    const today = cycleDay(at);
    // New persons on a day after today mean PostHog's clock is in a later day, or (just
    // past Saturday 00:00 UTC on the Pi's clock) its week is still the last one. Either way its
    // rows are not the board's days, and caching its "last week" would be a week out
    // for the whole day, so this read is dropped and the next one asks again.
    if (live.slice(today + 1, 7).some((count) => count > 0))
      throw new Error("PostHog's week is not the board's: new WUU after today");
    // Each query reads PostHog's own now(), so two run side by side can land either
    // side of Saturday 00:00 UTC, one counting the week before the other's. Ask both
    // again next time rather than keep a last week that is a week out all day.
    if (previous.week !== week) {
      lastWeek = undefined;
      throw new Error("PostHog's last week is not the live week's: read across its week rollover");
    }
    lastWeek = { key, previous };

    const wau = toWau(
      { live, lastWeek: previous.counts, target: targetWau, activation: activationPercent },
      at,
    );
    const row = wau.daily[today];
    const ahead = row.current > row.previous;
    if (last && !(last.key === key && last.ahead) && ahead && celebratedOn !== key) {
      celebratedOn = key;
      onTargetHit(row);
    }
    last = { key, ahead };
    return wau;
  };
}
