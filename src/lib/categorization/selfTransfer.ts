/**
 * Detects transfers to/from the statement's own account holder — money moving between
 * the person's own accounts (main wallet <-> savings pocket, different bank, etc.) rather
 * than to someone else. Nigerian statements often reorder name parts inconsistently
 * ("FWANGSHAK JARED EMMANUEL" vs "EMMANUEL FWANGSHAK JARED"), so this compares by word
 * overlap rather than exact string equality.
 */
export function isSelfTransfer(description: string, accountHolderName: string | null | undefined): boolean {
  if (!accountHolderName) return false;

  const ownWords = accountHolderName
    .toUpperCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  if (ownWords.length < 2) return false;

  const descUpper = description.toUpperCase();
  const matchedWords = ownWords.filter((w) => descUpper.includes(w));

  // Require most of the name to appear — a single shared word (e.g. a common first name)
  // isn't enough to call it a self-transfer.
  return matchedWords.length >= Math.min(2, ownWords.length) && matchedWords.length / ownWords.length >= 0.66;
}

function ownNameWords(accountHolderName: string | null | undefined): Set<string> {
  return new Set(
    (accountHolderName ?? "")
      .toUpperCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
}

/**
 * The narration with the account holder's own name taken out. Banks print the beneficiary's
 * name on transfers (on a credit to you, that's you), and a name never says what money was for
 * — but its words can trip keyword rules. Only a run of two or more of the holder's name words
 * in a row is removed (in any order), so a stranger who merely shares one name is left alone.
 */
export function withoutOwnName(text: string, accountHolderName: string | null | undefined): string {
  const own = ownNameWords(accountHolderName);
  if (own.size < 2) return text;
  const words = Array.from(text.matchAll(/[A-Za-z]+/g));
  const cut: [number, number][] = [];
  let runStart = -1;
  const close = (end: number) => {
    if (runStart !== -1 && end - runStart >= 2) cut.push([words[runStart].index!, words[end - 1].index! + words[end - 1][0].length]);
    runStart = -1;
  };
  for (let i = 0; i < words.length; i++) {
    const isOwn = own.has(words[i][0].toUpperCase());
    const joined = i > 0 && /^\s+$/.test(text.slice(words[i - 1].index! + words[i - 1][0].length, words[i].index!));
    if (isOwn && runStart !== -1 && joined) continue;
    close(i);
    if (isOwn) runStart = i;
  }
  close(words.length);
  let out = text;
  for (const [s, e] of cut.reverse()) out = `${out.slice(0, s)}${out.slice(e)}`;
  return out.replace(/\s{2,}/g, " ").trim();
}

/** When no sender/recipient name could be parsed: the holder's name straight after a
 * "to"/"from" — the only place in free text that says the money went to or came from them. */
export function namesSelfAfterToFrom(text: string, accountHolderName: string | null | undefined): boolean {
  for (const m of text.matchAll(/\b(?:to|from)\s*[:\-]?\s*([A-Za-z][A-Za-z ]{2,60})/gi)) {
    if (isSelfTransfer(m[1], accountHolderName)) return true;
  }
  return false;
}
