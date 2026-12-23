import { createHash, createHmac, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";

/**
 * The admin dashboard is guarded by one password, ADMIN_PASSWORD (set in Vercel). Signing in
 * sets an httpOnly cookie holding an expiry and an HMAC of it keyed from the password, so
 * changing the password signs everyone out. Without ADMIN_PASSWORD the dashboard stays shut.
 */

export const ADMIN_COOKIE = "ma_admin";
export const ADMIN_SESSION_SECONDS = 7 * 24 * 60 * 60;

function adminPassword(): string | null {
  const password = process.env.ADMIN_PASSWORD;
  return password && password.length >= 8 ? password : null;
}

export function adminConfigured(): boolean {
  return adminPassword() !== null;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export function passwordMatches(attempt: string): boolean {
  const password = adminPassword();
  if (!password) return false;
  return timingSafeEqual(digest(attempt), digest(password));
}

function sign(expiresAt: number, password: string): string {
  return createHmac("sha256", digest(`money-autopsy-admin:${password}`)).update(`admin:${expiresAt}`).digest("hex");
}

export function createAdminToken(now: number = Date.now()): string | null {
  const password = adminPassword();
  if (!password) return null;
  const expiresAt = now + ADMIN_SESSION_SECONDS * 1000;
  return `${expiresAt}.${sign(expiresAt, password)}`;
}

export function tokenIsValid(token: string | undefined, now: number = Date.now()): boolean {
  const password = adminPassword();
  if (!password || !token) return false;
  const [expiresRaw, signature] = token.split(".");
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || !signature) return false;
  const expected = Buffer.from(sign(expiresAt, password), "hex");
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether the current request comes from a signed-in admin. */
export async function isAdmin(): Promise<boolean> {
  const store = await cookies();
  return tokenIsValid(store.get(ADMIN_COOKIE)?.value);
}
