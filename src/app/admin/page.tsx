import { adminConfigured, isAdmin } from "@/lib/adminAuth";
import { listDiscounts } from "@/lib/discounts";
import { readDailyStats, readRecentUnlocks } from "@/lib/stats";
import { AdminDashboard } from "@/components/admin/dashboard";
import { AdminLogin } from "@/components/admin/login";

const RANGES = [7, 30, 90] as const;

export default async function AdminPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  // Read before anything else: it makes the page render per request, never prerendered at
  // build time (which would freeze it on whatever ADMIN_PASSWORD was at build).
  const { days: daysParam } = await searchParams;
  if (!adminConfigured()) return <AdminLogin setupNeeded />;
  if (!(await isAdmin())) return <AdminLogin />;

  const days = RANGES.find((d) => String(d) === daysParam) ?? 30;

  // Twice the range, so each figure can be compared with the period before it.
  const [history, discounts, recentUnlocks] = await Promise.all([
    readDailyStats(days * 2),
    listDiscounts(),
    readRecentUnlocks(10),
  ]);

  return (
    <AdminDashboard
      days={days}
      ranges={[...RANGES]}
      current={history.slice(days)}
      previous={history.slice(0, days)}
      discounts={discounts}
      recentUnlocks={recentUnlocks}
    />
  );
}
