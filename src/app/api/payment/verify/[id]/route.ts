import { NextRequest, NextResponse } from "next/server";
import { getSession, reportIdFromReference } from "@/lib/session";
import { getPaymentProvider } from "@/lib/payments";
import { shapeForStatus } from "@/lib/report";
import { unlockAfterPayment } from "@/lib/unlock";

/**
 * Actively confirms payment status with the provider and unlocks on success.
 *
 * The webhook (see /api/payment/paystack/webhook) is the source of truth in production,
 * but it can't reach a local dev server, and even in production it can lag behind the
 * browser redirect. The frontend calls this when the user lands back on /report with a
 * `reference` query param, so unlocking doesn't depend solely on the webhook arriving.
 * Safe to call repeatedly — verify() just reflects the provider's actual charge status,
 * and unlocking an already-unlocked session is a no-op.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) {
    return NextResponse.json({ error: "Report not found or has expired." }, { status: 404 });
  }

  if (session.status === "unlocked") {
    return NextResponse.json({ report: shapeForStatus(session.report, session.status) });
  }

  const provider = getPaymentProvider();
  if (provider.id === "mock") {
    // Mock payments unlock immediately via /api/payment/checkout — nothing to verify here.
    return NextResponse.json({ report: shapeForStatus(session.report, session.status) });
  }

  // The reference from the payment return URL, if it belongs to this report; otherwise the
  // latest checkout started (or, for reports from before references had suffixes, the id).
  const body = await req.json().catch(() => ({}));
  const started = Object.keys(session.checkouts ?? {});
  const asked = typeof body.reference === "string" ? body.reference : null;
  const reference =
    asked && reportIdFromReference(asked) === id && (asked === id || started.includes(asked))
      ? asked
      : (started.at(-1) ?? id);

  try {
    const result = await provider.verify(reference);
    if (result.success) {
      const updated = await unlockAfterPayment(session, id, reference, result.amountKobo);
      if (updated) return NextResponse.json({ report: shapeForStatus(updated.report, updated.status) });
    }
    return NextResponse.json({ report: shapeForStatus(session.report, session.status) });
  } catch (err) {
    console.error("Payment verification failed:", err);
    return NextResponse.json({ error: "Could not verify payment." }, { status: 500 });
  }
}
