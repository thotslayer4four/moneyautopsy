import { kv } from "@/lib/kv";
import { getSession, unlockSession, type SessionRecord } from "@/lib/session";
import { recordPaidUse } from "@/lib/discounts";
import { AUTOPSY_PRICE_KOBO } from "@/lib/payments/pricing";
import { countStats, recordRecentUnlock } from "@/lib/stats";

export type UnlockHow =
  /** A confirmed payment. `code` is the discount it used, if any. */
  | { kind: "paid"; amountKobo: number; code: string | null }
  /** A free code (or a 100% discount); its use was already claimed. */
  | { kind: "free"; code: string };

/**
 * The one way a report becomes unlocked, so every route (checkout, verify, webhook, discount)
 * counts it the same way. The webhook and the browser's verify call often both confirm the same
 * payment within a second of each other; a short-lived marker makes sure only the first one is
 * counted in the stats and in the code's uses.
 */
export async function unlockReport(id: string, how: UnlockHow): Promise<SessionRecord | undefined> {
  const session = await getSession(id);
  if (!session) return undefined;
  if (session.status === "unlocked") return session;

  const updated = await unlockSession(id);
  if (!updated) return undefined;

  let firstTime = true;
  try {
    firstTime = await kv.setIfAbsent(`money-autopsy:unlock-counted:${id}`, 1, 3 * 60 * 60);
  } catch (err) {
    console.error("Could not check whether the unlock was counted:", err);
  }
  if (!firstTime) return updated;

  if (how.kind === "paid") {
    const discounted = how.code !== null;
    await Promise.all([
      countStats({
        paidUnlocks: 1,
        revenueKobo: how.amountKobo,
        discountedUnlocks: discounted ? 1 : 0,
        discountKobo: discounted ? Math.max(0, AUTOPSY_PRICE_KOBO - how.amountKobo) : 0,
      }),
      discounted ? recordPaidUse(how.code!).catch((err) => console.error("Could not count the code's use:", err)) : null,
      recordRecentUnlock({ at: Date.now(), kind: "paid", amountKobo: how.amountKobo, code: how.code }),
    ]);
  } else {
    await Promise.all([
      countStats({ freeUnlocks: 1, discountKobo: AUTOPSY_PRICE_KOBO }),
      recordRecentUnlock({ at: Date.now(), kind: "free", amountKobo: 0, code: how.code }),
    ]);
  }
  return updated;
}

/**
 * What a provider reference was expected to charge, and with which code. A reference this
 * report never started (or a bare report id from before references had suffixes) is full price.
 */
export function expectedCharge(session: SessionRecord, reference: string): { amountKobo: number; code: string | null } {
  return session.checkouts?.[reference] ?? { amountKobo: AUTOPSY_PRICE_KOBO, code: null };
}

/** Unlocks after a provider confirmed `reference` was paid, if it paid at least what was asked. */
export async function unlockAfterPayment(
  session: SessionRecord,
  reportId: string,
  reference: string,
  paidKobo: number | undefined
): Promise<SessionRecord | undefined> {
  const expected = expectedCharge(session, reference);
  // A provider that doesn't report the amount (the mock) is trusted for what was asked.
  const paid = paidKobo ?? expected.amountKobo;
  if (paid < expected.amountKobo) {
    console.error(`Payment ${reference} was ₦${paid / 100}, less than the ₦${expected.amountKobo / 100} asked; not unlocking.`);
    return undefined;
  }
  return unlockReport(reportId, { kind: "paid", amountKobo: paid, code: expected.code });
}
