import { kv } from "@/lib/kv";

/**
 * Aggregate counters for the admin dashboard: one hash per day of counts, plus a short list of
 * recent unlocks. Nothing here identifies a person or holds statement content, in keeping with
 * reports themselves being deleted after two hours. Days are Lagos calendar days.
 *
 * Counting must never break the request it describes, so every write swallows its own errors.
 */

export const STAT_FIELDS = [
  "reports", // statements analysed into a report
  "unreadable", // statements we couldn't read well enough to analyse
  "saveFailed", // analysed but the report couldn't be saved
  "pdf",
  "csv",
  "transactions", // transactions across all analysed statements
  "checkouts", // payment pages opened
  "codesApplied", // discount codes accepted on the paywall
  "paidUnlocks",
  "freeUnlocks", // unlocked with a free code (or a 100% discount)
  "discountedUnlocks", // paid unlocks that used a discount code
  "revenueKobo",
  "discountKobo", // money given away through codes
] as const;

export type StatField = (typeof STAT_FIELDS)[number];
export type DayStats = Record<StatField, number> & { date: string };

export interface RecentUnlock {
  at: number;
  kind: "paid" | "free";
  amountKobo: number;
  code: string | null;
}

const DAY_TTL_SECONDS = 400 * 24 * 60 * 60;
const dayKey = (date: string) => `money-autopsy:stats:${date}`;
const RECENT_UNLOCKS = "money-autopsy:recent-unlocks";

/** YYYY-MM-DD in Lagos time. */
export function lagosDate(at: number = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

export async function countStats(fields: Partial<Record<StatField, number>>, at: number = Date.now()): Promise<void> {
  try {
    await kv.hincrBy(dayKey(lagosDate(at)), fields as Record<string, number>, DAY_TTL_SECONDS);
  } catch (err) {
    console.error("Could not record stats:", err);
  }
}

export async function recordRecentUnlock(unlock: RecentUnlock): Promise<void> {
  try {
    await kv.pushCapped(RECENT_UNLOCKS, unlock, 25);
  } catch (err) {
    console.error("Could not record unlock:", err);
  }
}

/** The last `days` Lagos days, oldest first, with zeros for quiet days. */
export async function readDailyStats(days: number, now: number = Date.now()): Promise<DayStats[]> {
  const dates: string[] = [];
  for (let i = days - 1; i >= 0; i--) dates.push(lagosDate(now - i * 24 * 60 * 60 * 1000));
  const hashes = await kv.hgetAllMany(dates.map(dayKey));
  return dates.map((date, i) => {
    const row = { date } as DayStats;
    for (const field of STAT_FIELDS) row[field] = hashes[i]?.[field] ?? 0;
    return row;
  });
}

export async function readRecentUnlocks(count = 10): Promise<RecentUnlock[]> {
  return kv.list<RecentUnlock>(RECENT_UNLOCKS, count);
}

export function sumStats(rows: DayStats[]): Record<StatField, number> {
  const total = Object.fromEntries(STAT_FIELDS.map((f) => [f, 0])) as Record<StatField, number>;
  for (const row of rows) for (const field of STAT_FIELDS) total[field] += row[field];
  return total;
}
