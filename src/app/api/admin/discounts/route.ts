import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/adminAuth";
import { createDiscount, generateCode, listDiscounts, type DiscountKind } from "@/lib/discounts";

export async function GET() {
  if (!(await isAdmin())) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  return NextResponse.json({ discounts: await listDiscounts() });
}

/** Creates a code. A blank code gets a random one. */
export async function POST(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const body = await req.json().catch(() => ({}));

  const kind: DiscountKind = ["percent", "fixed", "free"].includes(body.kind) ? body.kind : "percent";
  const optionalNumber = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));
  const code = typeof body.code === "string" && body.code.trim() ? body.code : generateCode();

  const result = await createDiscount({
    code,
    kind,
    value: kind === "free" ? 0 : Number(body.value),
    maxUses: optionalNumber(body.maxUses),
    expiresAt: optionalNumber(body.expiresAt),
    note: typeof body.note === "string" ? body.note : "",
  });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json({ discount: { ...result.discount, uses: 0 } });
}
