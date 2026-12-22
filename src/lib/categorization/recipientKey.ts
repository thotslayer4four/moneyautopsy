/**
 * Derives a stable-ish identity key for the counterparty of a transaction, so repeated
 * transactions to/from the same person/account can be linked even when the narration
 * wording varies slightly. Falls back to the guessed merchant name, then null.
 */
export function extractRecipientKey(rawDescription: string, merchant: string | null): string | null {
  // A Nigerian mobile number standing on its own (070/080/081/090/091…), never a run of digits
  // inside a longer transaction reference — "261213010201874763111281" is not phone 01020187476.
  const phone = rawDescription.match(/(?<!\d)0[789][01]\d{8}(?!\d)/);
  if (phone) return `phone:${phone[0]}`;

  const account = rawDescription.match(/\b\d{10}\b/);
  if (account) return `acct:${account[0]}`;

  if (merchant) return `name:${merchant.toLowerCase().trim()}`;

  return null;
}
