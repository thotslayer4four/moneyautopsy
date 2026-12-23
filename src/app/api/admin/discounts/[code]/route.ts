import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/adminAuth";
import { deleteDiscount, setDiscountActive } from "@/lib/discounts";

/** Turns a code on or off. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const { code } = await params;
  const body = await req.json().catch(() => ({}));
  if (typeof body.active !== "boolean") return NextResponse.json({ error: "Say whether the code is active." }, { status: 400 });
  const updated = await setDiscountActive(code, body.active);
  if (!updated) return NextResponse.json({ error: "No such code." }, { status: 404 });
  return NextResponse.json({ discount: updated });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  const { code } = await params;
  await deleteDiscount(code);
  return NextResponse.json({ ok: true });
}
