import { randomInt } from "crypto";
import { kv } from "@/lib/kv";
import { AUTOPSY_PRICE_KOBO } from "@/lib/payments/pricing";

/**
 * Discount codes, created in /admin and typed in on the paywall.
 *
 *  - percent: that share off the price (100% is the same as free).
 *  - fixed:   that many naira off, never below zero.
 *  - free:    skips payment entirely; the report unlocks as soon as the code is applied.
 *
 * Codes are stored uppercase and matched case-insensitively. A code is "used" once the report
 * it was applied to actually unlocks, so abandoned checkouts don't burn uses.
 */

export type DiscountKind = "percent" | "fixed" | "free";

export interface DiscountCode {
  code: string;
  kind: DiscountKind;
  /** Percent off (1–100) for "percent", naira off for "fixed", 0 for "free". */
  value: number;
  /** Null for unlimited. */
  maxUses: number | null;
  /** Epoch ms, or null for never. */
  expiresAt: number | null;
  active: boolean;
  /** Private note for the admin, e.g. who the code was made for. */
  note: string;
  createdAt: number;
}

export interface DiscountWithUsage extends DiscountCode {
  uses: number;
}

const ALL_CODES = "money-autopsy:discounts";
const codeKey = (code: string) => `money-autopsy:discount:${code}`;
const usesKey = (code: string) => `money-autopsy:discount-uses:${code}`;

export const CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;

export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

/** A readable random code without look-alike characters (no 0/O or 1/I/L). */
export function generateCode(prefix = ""): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let body = "";
  for (let i = 0; i < 8; i++) body += alphabet[randomInt(alphabet.length)];
  return normalizeCode(prefix ? `${prefix}-${body}` : body);
}

/** The price in kobo after a discount. */
export function discountedPriceKobo(discount: Pick<DiscountCode, "kind" | "value">, fullKobo = AUTOPSY_PRICE_KOBO): number {
  if (discount.kind === "free") return 0;
  if (discount.kind === "percent") {
    const pct = Math.min(100, Math.max(0, discount.value));
    // Whole naira, rounded so the person never pays a fraction of a naira more than the stated discount.
    return Math.max(0, Math.floor((fullKobo * (100 - pct)) / 100 / 100) * 100);
  }
  return Math.max(0, fullKobo - Math.round(discount.value * 100));
}

export function describeDiscount(discount: Pick<DiscountCode, "kind" | "value">): string {
  if (discount.kind === "free") return "Free unlock";
  if (discount.kind === "percent") return discount.value >= 100 ? "100% off" : `${discount.value}% off`;
  return `₦${discount.value.toLocaleString("en-NG")} off`;
}

export type NewDiscount = Omit<DiscountCode, "createdAt" | "active"> & { active?: boolean };

/** Checks an admin's input and returns the error to show, or null when it's fine. */
export function validateNewDiscount(input: NewDiscount): string | null {
  if (!CODE_PATTERN.test(input.code)) return "Codes are 3–32 letters, numbers, dashes or underscores.";
  if (!["percent", "fixed", "free"].includes(input.kind)) return "Choose a discount type.";
  if (input.kind === "percent" && !(Number.isInteger(input.value) && input.value >= 1 && input.value <= 100))
    return "A percentage must be a whole number from 1 to 100.";
  if (input.kind === "fixed" && !(Number.isInteger(input.value) && input.value >= 1))
    return "The amount off must be at least ₦1.";
  if (input.maxUses !== null && !(Number.isInteger(input.maxUses) && input.maxUses >= 1))
    return "Max uses must be a whole number of 1 or more, or left blank for unlimited.";
  if (input.expiresAt !== null && !(Number.isFinite(input.expiresAt) && input.expiresAt > Date.now()))
    return "The expiry date must be in the future.";
  if (input.note.length > 200) return "Keep the note under 200 characters.";
  return null;
}

export async function createDiscount(input: NewDiscount): Promise<{ ok: true; discount: DiscountCode } | { ok: false; error: string }> {
  const discount: DiscountCode = {
    ...input,
    code: normalizeCode(input.code),
    value: input.kind === "free" ? 0 : input.value,
    note: input.note.trim(),
    active: input.active ?? true,
    createdAt: Date.now(),
  };
  const error = validateNewDiscount(discount);
  if (error) return { ok: false, error };
  if (!(await kv.setIfAbsent(codeKey(discount.code), discount, 10 * 365 * 24 * 60 * 60)))
    return { ok: false, error: "That code already exists." };
  await kv.sadd(ALL_CODES, discount.code);
  return { ok: true, discount };
}

export async function getDiscount(code: string): Promise<DiscountCode | null> {
  const normalized = normalizeCode(code);
  if (!CODE_PATTERN.test(normalized)) return null;
  return kv.get<DiscountCode>(codeKey(normalized));
}

export async function getUses(code: string): Promise<number> {
  return Number((await kv.get<number>(usesKey(code))) ?? 0);
}

export async function listDiscounts(): Promise<DiscountWithUsage[]> {
  const codes = await kv.smembers(ALL_CODES);
  const [records, uses] = await Promise.all([
    kv.getMany<DiscountCode>(codes.map(codeKey)),
    kv.getMany<number>(codes.map(usesKey)),
  ]);
  return records
    .map((record, i) => (record ? { ...record, uses: Number(uses[i] ?? 0) } : null))
    .filter((d): d is DiscountWithUsage => d !== null)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function setDiscountActive(code: string, active: boolean): Promise<DiscountCode | null> {
  const discount = await getDiscount(code);
  if (!discount) return null;
  const updated = { ...discount, active };
  await kv.set(codeKey(discount.code), updated, 10 * 365 * 24 * 60 * 60);
  return updated;
}

export async function deleteDiscount(code: string): Promise<void> {
  const normalized = normalizeCode(code);
  await Promise.all([kv.del(codeKey(normalized)), kv.del(usesKey(normalized)), kv.srem(ALL_CODES, normalized)]);
}

export type DiscountCheck = { ok: true; discount: DiscountCode; priceKobo: number } | { ok: false; error: string };

/** Whether a code can be used right now, and the price it gives. Doesn't use it up. */
export async function checkDiscount(rawCode: string): Promise<DiscountCheck> {
  const discount = await getDiscount(rawCode);
  if (!discount || !discount.active) return { ok: false, error: "That code isn't valid." };
  if (discount.expiresAt !== null && discount.expiresAt <= Date.now()) return { ok: false, error: "That code has expired." };
  if (discount.maxUses !== null && (await getUses(discount.code)) >= discount.maxUses)
    return { ok: false, error: "That code has been used up." };
  return { ok: true, discount, priceKobo: discountedPriceKobo(discount) };
}

/**
 * Uses up one redemption of a code for an unlock with nothing to pay. Atomic, so two people
 * racing for the last use of a limited code can't both get it: true when this call got a use.
 */
export async function claimFreeUse(discount: DiscountCode): Promise<boolean> {
  const next = await kv.incrBy(usesKey(discount.code), 1);
  if (discount.maxUses !== null && next > discount.maxUses) {
    await kv.incrBy(usesKey(discount.code), -1);
    return false;
  }
  return true;
}

/** Counts a use for a paid, discounted unlock. Payment has already happened, so it's never refused. */
export async function recordPaidUse(code: string): Promise<void> {
  await kv.incrBy(usesKey(normalizeCode(code)), 1);
}
