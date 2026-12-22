import { institutionFromFragment, institutionFromSessionId, institutionNamed, type Institution } from "@/lib/banks";
import type { Counterparty, TransactionDirection } from "@/lib/types";
import { cleanDescription } from "./normalize";

const TRANSFER_LEAD = /^(?:.*?\b)?(?:transfer|trf|tfr)\s*(?:from|to)\s*[:\-]?\s*(.*)$/i;
// A full 10-digit NUBAN, or the masked form statements print ("302****630").
const ACCOUNT = /^(?:\d{10}|\d{2,4}\*{2,}\d{2,4})$/;

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Splits a narration into who the money went to or came from, their bank, their account, and
 * whatever note came with it. Works on the pipe-separated narrations OPay-style statements print
 * ("Transfer from ADA OBI | Kuda MFB | 204****276 | rent"), recognising the bank from the NIP
 * directory rather than by position, so a bank is never shown as a person and a bank name cut
 * in half by a wrapped line is still recognised. For money coming in, the sending bank can also
 * be read off the NIP session ID when the narration doesn't name it.
 */
export function parseCounterparty(
  description: string,
  rawDescription: string,
  direction: TransactionDirection
): Counterparty | null {
  // The session ID's institution is the SENDER's — for money going out that's the person's own bank.
  const fromSession = direction === "in" ? institutionFromSessionId(rawDescription) : null;

  let name: string | null = null;
  let bank: Institution | null = null;
  let account: string | null = null;
  const remarks: string[] = [];

  const segments = description.split("|").map((s) => cleanDescription(s)).filter(Boolean);
  if (segments.length === 0) return null;
  const piped = segments.length > 1;

  segments.forEach((segment, index) => {
    // Free-text narrations keep the older name guess (guessMerchant); only piped ones are split here.
    const lead = piped && index === 0 ? segment.match(TRANSFER_LEAD) : null;
    if (lead) {
      const candidate = cleanDescription(lead[1]);
      const asBank = candidate ? institutionNamed(candidate) : null;
      if (asBank) bank ??= asBank;
      else if (candidate && !/^\d+$/.test(candidate.replace(/\s/g, ""))) name = candidate;
      else if (candidate && ACCOUNT.test(candidate)) account ??= candidate;
      return;
    }
    if (!piped) return; // free-text narrations: only the "transfer to/from" lead is safe to read
    if (ACCOUNT.test(segment)) {
      account ??= segment;
      return;
    }
    const named = institutionNamed(segment);
    if (named) {
      bank ??= named;
      return;
    }
    const fragment = !bank && !/\d/.test(segment) ? institutionFromFragment(segment, fromSession) : null;
    if (fragment) {
      bank = fragment;
      return;
    }
    remarks.push(segment);
  });

  bank ??= fromSession;

  // A remark that is only the sender's name again, often behind a bank's routing code
  // ("FIPMBFYAKTU EMMANUEL" after "Transfer from YAKTU EMMANUEL"), says nothing new.
  const nameKey = name ? squash(name) : "";
  const remark = remarks.filter((r) => !nameKey || !squash(r).endsWith(nameKey)).join(" · ") || null;

  if (!name && !bank && !account && !remark) return null;
  const chosen = bank as Institution | null;
  return { name, bank: chosen?.name ?? null, bankCode: chosen?.code ?? null, account, remark };
}

/** Whether this text is just a bank's name — so it is never taken as the counterparty. */
export function isInstitutionName(text: string | null): boolean {
  return !!text && !!institutionNamed(text);
}

/** The counterparty fields for a new transaction: the parsed counterparty, and the merchant
 * name to show — the counterparty's own name when the narration gives one, never a bank. */
export function counterpartyFields(
  description: string,
  rawDescription: string,
  direction: TransactionDirection,
  guessedMerchant: string | null
): { counterparty: Counterparty | null; merchant: string | null } {
  const counterparty = parseCounterparty(description, rawDescription, direction);
  const merchant = counterparty?.name ?? (isInstitutionName(guessedMerchant) ? null : guessedMerchant);
  return { counterparty, merchant };
}
