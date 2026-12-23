"use client";

import { useState } from "react";
import { formatNaira } from "@/lib/format";
import type { DayStats } from "@/lib/stats";

/** A round axis top that leaves a little headroom: 1, 2, 5 × 10ⁿ. */
function niceMax(value: number): number {
  if (value <= 4) return 4;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * magnitude >= value) return step * magnitude;
  return 10 * magnitude;
}

const shortDate = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

const SERIES = [
  { key: "reports", label: "Reports", color: "bg-series-reports" },
  { key: "unlocks", label: "Unlocks", color: "bg-series-unlocks" },
] as const;

/** Reports and unlocks per day, as paired columns with a per-day tooltip and a table view. */
export function DailyChart({ days }: { days: DayStats[] }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const rows = days.map((d) => ({
    date: d.date,
    reports: d.reports,
    unlocks: d.paidUnlocks + d.freeUnlocks,
    revenueKobo: d.revenueKobo,
  }));
  const top = niceMax(Math.max(0, ...rows.map((r) => Math.max(r.reports, r.unlocks))));
  const ticks = [0, top / 4, top / 2, (top * 3) / 4, top];
  const labelled = new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1]);
  const active = hovered === null ? null : rows[hovered];

  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-border-strong bg-surface p-5">
      <ul className="flex gap-5 text-sm text-foreground-secondary" aria-label="Legend">
        {SERIES.map((s) => (
          <li key={s.key} className="flex items-center gap-2">
            <span aria-hidden className={`size-3 rounded-[3px] ${s.color}`} />
            {s.label}
          </li>
        ))}
      </ul>

      <div className="flex gap-3" aria-hidden>
        {/* Y axis */}
        <div className="relative h-56 w-8 shrink-0 text-right text-xs tabular-nums text-foreground-muted">
          {ticks.map((t) => (
            <span key={t} className="absolute right-0" style={{ bottom: `${(t / top) * 100}%`, transform: "translateY(50%)" }}>
              {Number.isInteger(t) ? t.toLocaleString("en-NG") : ""}
            </span>
          ))}
        </div>

        <div className="relative min-w-0 flex-1">
          {/* Gridlines */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-56">
            {ticks.map((t) => (
              <div key={t} className="absolute inset-x-0 border-t border-border" style={{ bottom: `${(t / top) * 100}%` }} />
            ))}
          </div>

          {/* Columns */}
          <div className="relative flex h-56 items-end" onPointerLeave={() => setHovered(null)}>
            {rows.map((row, i) => (
              <div
                key={row.date}
                className="flex h-full flex-1 items-end justify-center gap-[2px] px-[1px]"
                onPointerEnter={() => setHovered(i)}
                style={{ background: hovered === i ? "var(--accent-wash)" : undefined }}
              >
                {SERIES.map((s) => {
                  const value = row[s.key];
                  return (
                    <div
                      key={s.key}
                      className={`w-full max-w-3 rounded-t-[4px] ${s.color}`}
                      style={{ height: `${(value / top) * 100}%`, minHeight: value > 0 ? 2 : 0 }}
                    />
                  );
                })}
              </div>
            ))}

            {active && hovered !== null && (
              <div
                className="pointer-events-none absolute bottom-full z-10 mb-2 w-max rounded-xl border border-border-strong bg-surface-raised px-3 py-2 text-xs shadow-lg"
                style={{
                  left: `${((hovered + 0.5) / rows.length) * 100}%`,
                  transform: `translateX(${hovered < rows.length / 4 ? "-10%" : hovered > (rows.length * 3) / 4 ? "-90%" : "-50%"})`,
                }}
              >
                <p className="mb-1 font-semibold">{shortDate(active.date)}</p>
                {SERIES.map((s) => (
                  <p key={s.key} className="flex items-center gap-2 text-foreground-secondary">
                    <span className={`size-2 rounded-[2px] ${s.color}`} />
                    {s.label}
                    <span className="ml-auto pl-3 font-semibold tabular-nums text-foreground">{active[s.key]}</span>
                  </p>
                ))}
                <p className="mt-1 text-foreground-secondary">
                  Revenue <span className="font-semibold tabular-nums text-foreground">{formatNaira(active.revenueKobo / 100)}</span>
                </p>
              </div>
            )}
          </div>

          {/* X axis */}
          <div className="relative mt-2 h-4 text-xs text-foreground-muted">
            {rows.map((row, i) =>
              labelled.has(i) ? (
                <span
                  key={row.date}
                  className="absolute whitespace-nowrap"
                  style={{
                    left: `${((i + 0.5) / rows.length) * 100}%`,
                    transform: `translateX(${i === 0 ? "-25%" : i === rows.length - 1 ? "-75%" : "-50%"})`,
                  }}
                >
                  {shortDate(row.date)}
                </span>
              ) : null
            )}
          </div>
        </div>
      </div>

      <details className="text-sm">
        <summary className="cursor-pointer text-foreground-secondary hover:text-foreground">Show as a table</summary>
        <div className="mt-3 max-h-72 overflow-y-auto">
          <table className="w-full text-left tabular-nums">
            <thead className="sticky top-0 bg-surface text-foreground-muted">
              <tr>
                <th className="py-2 font-medium">Day</th>
                <th className="py-2 text-right font-medium">Reports</th>
                <th className="py-2 text-right font-medium">Unlocks</th>
                <th className="py-2 text-right font-medium">Revenue</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {[...rows].reverse().map((row) => (
                <tr key={row.date}>
                  <td className="py-2">{shortDate(row.date)}</td>
                  <td className="py-2 text-right">{row.reports}</td>
                  <td className="py-2 text-right">{row.unlocks}</td>
                  <td className="py-2 text-right">{formatNaira(row.revenueKobo / 100)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
