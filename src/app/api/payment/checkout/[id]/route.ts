import { NextRequest, NextResponse } from "next/server";
import { getSession, updateSessionPayment } from "@/lib/session";
import { getPaymentProvider } from "@/lib/payments";
import { AUTOPSY_PRICE_KOBO } from "@/lib/payments/pricing";
import { checkDiscount } from "@/lib/discounts";
import { shapeForStatus } from "@/lib/report";
import { SITE_URL } from "@/lib/brand";
import { countStats } from "@/lib/stats";
import { unlockAfterPayment } from "@/lib/unlock";

/**
 * Single entry point the frontend calls to start payment. Which provider actually runs is
 * an application/environment decision (see lib/payments), never something the client picks.
 * Mock mode unlocks immediately; a real provider returns a redirect URL and the report
 * only unlocks once that provider confirms the charge (webhook or verify).
 *
 * The price is the full price, or the discounted one if a code was applied on the paywall
 * (re-checked here, since a code can expire or run out between applying it and paying).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) {
    return NextResponse.json({ error: "Report not found or has expired." }, { status: 404 });
  }
  if (session.status === "unlocked") {
    return NextResponse.json({ mode: "unlocked", report: shapeForStatus(session.report, session.status) });
  }

  let amountKobo = AUTOPSY_PRICE_KOBO;
  let code: string | null = null;
  if (session.discount) {
    const check = await checkDiscount(session.discount.code);
    if (!check.ok || check.priceKobo === 0) {
      await updateSessionPayment(id, (record) => {
        record.discount = null;
      });
      return NextResponse.json(
        { error: check.ok ? "Please apply your code again." : `${check.error} You can pay the full price instead.`, discountRemoved: true },
        { status: 409 }
      );
    }
    amountKobo = check.priceKobo;
    code = check.discount.code;
  }

  // A fresh reference per attempt: Paystack refuses to reuse one, and the price can differ
  // between attempts once a code is applied or removed.
  const reference = `${id}_${Date.now().toString(36)}`;
  const saved = await updateSessionPayment(id, (record) => {
    record.checkouts = { ...record.checkouts, [reference]: { amountKobo, code } };
  });
  if (!saved) return NextResponse.json({ error: "Report not found or has expired." }, { status: 404 });
  await countStats({ checkouts: 1 });

  const provider = getPaymentProvider();

  if (provider.id === "mock") {
    const updated = await unlockAfterPayment(saved, id, reference, amountKobo);
    if (!updated) return NextResponse.json({ error: "Could not unlock report." }, { status: 500 });
    return NextResponse.json({ mode: "unlocked", report: shapeForStatus(updated.report, updated.status) });
  }

  const body = await req.json().catch(() => ({}));
  const email = typeof body.email === "string" ? body.email : "guest@moneyautopsy.app";

  try {
    const result = await provider.initialize({
      email,
      amountKobo,
      reference,
      // Production always returns to the real domain; previews and local dev return to wherever
      // the checkout started, so testing a preview doesn't bounce you to the live site.
      callbackUrl: `${process.env.VERCEL_ENV === "production" ? SITE_URL : new URL(req.url).origin}/report`,
    });
    return NextResponse.json({ mode: "redirect", url: result.authorizationUrl });
  } catch (err) {
    console.error("Checkout initialize failed:", err);
    return NextResponse.json({ error: "Could not start payment." }, { status: 500 });
  }
}
