import { NextRequest, NextResponse } from "next/server";
import { getSession, updateSessionPayment } from "@/lib/session";
import { checkDiscount, claimFreeUse, describeDiscount } from "@/lib/discounts";
import { kv } from "@/lib/kv";
import { AUTOPSY_PRICE_KOBO } from "@/lib/payments/pricing";
import { shapeForStatus } from "@/lib/report";
import { countStats } from "@/lib/stats";
import { unlockReport } from "@/lib/unlock";

/** Guessing codes is capped per report and per network address. */
async function tooManyAttempts(req: NextRequest, id: string): Promise<boolean> {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const [perReport, perIp] = await Promise.all([
    kv.incrBy(`money-autopsy:code-attempts:report:${id}`, 1, 2 * 60 * 60),
    kv.incrBy(`money-autopsy:code-attempts:ip:${ip}`, 1, 60 * 60),
  ]);
  return perReport > 10 || perIp > 30;
}

/**
 * Applies a discount code to a report before payment. A code that brings the price to zero
 * unlocks the report straight away; any other discount is remembered on the report so checkout
 * charges the lower price.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) return NextResponse.json({ error: "Report not found or has expired." }, { status: 404 });
  if (session.status === "unlocked") {
    return NextResponse.json({ mode: "unlocked", report: shapeForStatus(session.report, session.status) });
  }

  const body = await req.json().catch(() => ({}));
  const code = typeof body.code === "string" ? body.code : "";
  if (!code.trim()) return NextResponse.json({ error: "Enter a code." }, { status: 400 });

  if (await tooManyAttempts(req, id)) {
    return NextResponse.json({ error: "Too many tries. Please wait a while and try again." }, { status: 429 });
  }

  const check = await checkDiscount(code);
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
  const { discount, priceKobo } = check;

  if (priceKobo === 0) {
    if (!(await claimFreeUse(discount))) {
      return NextResponse.json({ error: "That code has been used up." }, { status: 400 });
    }
    await countStats({ codesApplied: 1 });
    const updated = await unlockReport(id, { kind: "free", code: discount.code });
    if (!updated) return NextResponse.json({ error: "Could not unlock report." }, { status: 500 });
    return NextResponse.json({ mode: "unlocked", report: shapeForStatus(updated.report, updated.status) });
  }

  await updateSessionPayment(id, (record) => {
    record.discount = { code: discount.code, amountKobo: priceKobo };
  });
  await countStats({ codesApplied: 1 });
  return NextResponse.json({
    mode: "discounted",
    code: discount.code,
    label: describeDiscount(discount),
    priceNgn: priceKobo / 100,
    fullPriceNgn: AUTOPSY_PRICE_KOBO / 100,
  });
}

/** Removes an applied code, back to full price. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const updated = await updateSessionPayment(id, (record) => {
    record.discount = null;
  });
  if (!updated) return NextResponse.json({ error: "Report not found or has expired." }, { status: 404 });
  return NextResponse.json({ priceNgn: AUTOPSY_PRICE_KOBO / 100 });
}
