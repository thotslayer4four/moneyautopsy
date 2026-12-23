import Link from "next/link";
import { Container } from "@/components/layout/container";
import { SiteHeader } from "@/components/layout/site-header";
import { formatNaira } from "@/lib/format";
import { cn } from "@/lib/utils";
import { sumStats, type DayStats, type RecentUnlock, type StatField } from "@/lib/stats";
import type { DiscountWithUsage } from "@/lib/discounts";
import { DailyChart } from "./daily-chart";
import { DiscountsPanel } from "./discounts-panel";
import { SignOutButton } from "./sign-out-button";

type Totals = Record<StatField, number>;

const pct = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const formatPct = (value: number | null) => (value === null ? "–" : `${Math.round(value * 1000) / 10}%`);
const formatCount = (value: number) => value.toLocaleString("en-NG");

/** "+12% vs previous 30 days", or nothing when there's no earlier figure to compare with. */
function Delta({ now, before, days }: { now: number; before: number; days: number }) {
  if (before === 0) return <span className="text-foreground-muted">No earlier data</span>;
  const change = (now - before) / before;
  const rounded = Math.round(change * 100);
  return (
    <span className="text-foreground-muted">
      <span className={cn("font-medium", rounded > 0 && "text-accent", rounded < 0 && "text-destructive")}>
        {rounded > 0 ? "▲" : rounded < 0 ? "▼" : ""} {rounded === 0 ? "No change" : `${Math.abs(rounded)}%`}
      </span>{" "}
      vs previous {days} days
    </span>
  );
}

function StatTile({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-border-strong bg-surface p-5">
      <p className="text-sm text-foreground-secondary">{label}</p>
      <p className="text-3xl font-semibold tracking-tight tabular-nums">{value}</p>
      {children && <p className="text-xs">{children}</p>}
    </div>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {description && <p className="text-sm text-foreground-secondary">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Reports → payment page opened → unlocked, each as a share of reports. */
function Funnel({ totals }: { totals: Totals }) {
  const unlocks = totals.paidUnlocks + totals.freeUnlocks;
  const steps = [
    { label: "Reports made", value: totals.reports },
    { label: "Opened payment", value: totals.checkouts },
    { label: "Unlocked", value: unlocks },
  ];
  const top = Math.max(1, ...steps.map((s) => s.value));
  return (
    <div className="flex flex-col gap-4 rounded-2xl border border-border-strong bg-surface p-5">
      {steps.map((step, i) => (
        <div key={step.label} className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-4 text-sm">
            <span className="text-foreground-secondary">{step.label}</span>
            <span className="tabular-nums">
              <span className="font-semibold">{formatCount(step.value)}</span>
              {i > 0 && <span className="text-foreground-muted"> · {formatPct(pct(step.value, totals.reports))}</span>}
            </span>
          </div>
          <div className="h-3 w-full rounded-full bg-foreground/[0.05]">
            <div
              className="h-3 rounded-full bg-accent"
              style={{ width: `${(step.value / top) * 100}%`, minWidth: step.value > 0 ? 6 : 0 }}
            />
          </div>
        </div>
      ))}
      <p className="text-xs text-foreground-muted">
        Free-code unlocks count as unlocked. Someone can open the payment page more than once.
      </p>
    </div>
  );
}

function StatementHealth({ totals }: { totals: Totals }) {
  const attempts = totals.reports + totals.unreadable + totals.saveFailed;
  const rows = [
    { label: "Read successfully", value: formatPct(pct(totals.reports, attempts)) },
    { label: "Couldn't read", value: formatCount(totals.unreadable) },
    { label: "Couldn't save", value: formatCount(totals.saveFailed) },
    { label: "PDF / CSV", value: `${formatCount(totals.pdf)} / ${formatCount(totals.csv)}` },
    {
      label: "Transactions per statement",
      value: totals.reports ? formatCount(Math.round(totals.transactions / totals.reports)) : "–",
    },
  ];
  return (
    <dl className="divide-y divide-border rounded-2xl border border-border-strong bg-surface px-5">
      {rows.map((row) => (
        <div key={row.label} className="flex items-baseline justify-between gap-4 py-3 text-sm">
          <dt className="text-foreground-secondary">{row.label}</dt>
          <dd className="font-semibold tabular-nums">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function timeAgo(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function RecentUnlocks({ unlocks }: { unlocks: RecentUnlock[] }) {
  if (!unlocks.length) {
    return <p className="rounded-2xl border border-border-strong bg-surface p-5 text-sm text-foreground-muted">No unlocks yet.</p>;
  }
  return (
    <ul className="divide-y divide-border rounded-2xl border border-border-strong bg-surface px-5">
      {unlocks.map((u, i) => (
        <li key={`${u.at}-${i}`} className="flex items-baseline justify-between gap-4 py-3 text-sm">
          <span className="flex flex-col">
            <span className="font-medium">{u.kind === "free" ? "Free unlock" : formatNaira(u.amountKobo / 100)}</span>
            {u.code && <span className="text-xs text-foreground-muted">Code {u.code}</span>}
          </span>
          <span className="text-foreground-muted">{timeAgo(u.at)}</span>
        </li>
      ))}
    </ul>
  );
}

export function AdminDashboard({
  days,
  ranges,
  current,
  previous,
  discounts,
  recentUnlocks,
}: {
  days: number;
  ranges: number[];
  current: DayStats[];
  previous: DayStats[];
  discounts: DiscountWithUsage[];
  recentUnlocks: RecentUnlock[];
}) {
  const now = sumStats(current);
  const before = sumStats(previous);
  const unlocksNow = now.paidUnlocks + now.freeUnlocks;
  const today = current.at(-1);

  return (
    <div className="min-h-dvh pb-24">
      <SiteHeader />
      <Container size="wide" className="flex flex-col gap-12">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-3xl font-semibold tracking-tight">Admin</h1>
            <p className="text-sm text-foreground-secondary">
              Today so far: {formatCount(today?.reports ?? 0)} reports, {formatCount((today?.paidUnlocks ?? 0) + (today?.freeUnlocks ?? 0))}{" "}
              unlocks, {formatNaira((today?.revenueKobo ?? 0) / 100)}. Days are Lagos time.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <nav aria-label="Date range" className="flex rounded-full border border-border-strong bg-surface p-1 text-sm">
              {ranges.map((range) => (
                <Link
                  key={range}
                  href={`/admin?days=${range}`}
                  aria-current={range === days ? "page" : undefined}
                  className={cn(
                    "rounded-full px-4 py-1.5 font-medium transition-colors",
                    range === days ? "bg-foreground text-background" : "text-foreground-secondary hover:text-foreground"
                  )}
                >
                  {range} days
                </Link>
              ))}
            </nav>
            <SignOutButton />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatTile label="Revenue" value={formatNaira(now.revenueKobo / 100)}>
            <Delta now={now.revenueKobo} before={before.revenueKobo} days={days} />
          </StatTile>
          <StatTile label="Reports made" value={formatCount(now.reports)}>
            <Delta now={now.reports} before={before.reports} days={days} />
          </StatTile>
          <StatTile label="Unlocks" value={formatCount(unlocksNow)}>
            <span className="text-foreground-muted">
              {formatCount(now.paidUnlocks)} paid · {formatCount(now.freeUnlocks)} free
            </span>
          </StatTile>
          <StatTile label="Paid conversion" value={formatPct(pct(now.paidUnlocks, now.reports))}>
            <span className="text-foreground-muted">
              Previous {days} days: {formatPct(pct(before.paidUnlocks, before.reports))}
            </span>
          </StatTile>
        </div>

        <Section title="Reports and unlocks per day">
          <DailyChart days={current} />
        </Section>

        <div className="grid grid-cols-1 gap-12 lg:grid-cols-2">
          <Section title="From report to unlock" description={`The last ${days} days.`}>
            <Funnel totals={now} />
          </Section>
          <Section title="Statements" description={`How well uploads were read in the last ${days} days.`}>
            <StatementHealth totals={now} />
          </Section>
        </div>

        <div className="grid grid-cols-1 gap-12 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <Section
              title="Discount codes"
              description={`${formatCount(now.codesApplied)} codes applied and ${formatNaira(now.discountKobo / 100)} given away in the last ${days} days.`}
            >
              <DiscountsPanel initial={discounts} />
            </Section>
          </div>
          <Section title="Latest unlocks">
            <RecentUnlocks unlocks={recentUnlocks} />
          </Section>
        </div>
      </Container>
    </div>
  );
}
