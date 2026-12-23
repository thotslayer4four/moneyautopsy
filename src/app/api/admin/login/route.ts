import { NextRequest, NextResponse } from "next/server";
import { ADMIN_COOKIE, ADMIN_SESSION_SECONDS, adminConfigured, createAdminToken, passwordMatches } from "@/lib/adminAuth";
import { kv } from "@/lib/kv";

export async function POST(req: NextRequest) {
  if (!adminConfigured()) {
    return NextResponse.json({ error: "The admin password isn't set up yet (ADMIN_PASSWORD)." }, { status: 503 });
  }

  // At most 10 wrong passwords per address every 15 minutes.
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const attemptsKey = `money-autopsy:admin-login-failures:${ip}`;
  if (Number((await kv.get<number>(attemptsKey)) ?? 0) >= 10) {
    return NextResponse.json({ error: "Too many tries. Wait 15 minutes and try again." }, { status: 429 });
  }

  const body = await req.json().catch(() => ({}));
  const password = typeof body.password === "string" ? body.password : "";
  if (!passwordMatches(password)) {
    await kv.incrBy(attemptsKey, 1, 15 * 60);
    return NextResponse.json({ error: "Wrong password." }, { status: 401 });
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set(ADMIN_COOKIE, createAdminToken()!, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: ADMIN_SESSION_SECONDS,
  });
  return res;
}
