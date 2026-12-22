import directory from "./nip-codes.json";

/**
 * Nigerian banks, microfinance banks, PSBs and wallets, keyed by their NIP institution code.
 *
 * Two jobs:
 *  - Recognise a bank name inside a narration ("Transfer from ADA | Kuda MFB | 204****276"), so a
 *    bank is never mistaken for the counterparty's name — including a bank name cut in half by a
 *    wrapped line ("Of Nigeria" is the tail of "First Bank of Nigeria").
 *  - Read the sending bank off a NIP session ID: a 30-digit reference that starts with the
 *    sending institution's code, then the date and time (000016 2612011055 33 … = First Bank).
 */
export interface Institution {
  code: string;
  /** Short, familiar name for display: "GTBank", "OPay", "Kuda". */
  name: string;
  /** The name as the NIP directory lists it. */
  officialName: string;
  category: string;
}

// The directory's names are official and sometimes awkward ("Paycom(Opay)", "StanbicIBTC Bank");
// people know these by their everyday names.
const DISPLAY_NAMES: Record<string, string> = {
  "000003": "FCMB",
  "000004": "UBA",
  "000006": "Jaiz Bank",
  "000010": "Ecobank",
  "000012": "Stanbic IBTC",
  "000013": "GTBank",
  "000015": "Zenith Bank",
  "000021": "Standard Chartered",
  "100004": "OPay",
  "100033": "PalmPay",
  "090267": "Kuda",
  "090405": "Moniepoint",
  "090110": "VFD MFB",
};

// Other ways narrations name the big institutions. Each must be specific enough that it can't
// be a person's name on its own.
const EXTRA_ALIASES: Record<string, string[]> = {
  "000001": ["sterling"],
  "000003": ["first city monument bank"],
  "000004": ["uba", "united bank for africa plc"],
  "000007": ["fidelity"],
  "000010": ["ecobank nigeria"],
  "000012": ["stanbic", "stanbic ibtc bank"],
  "000013": ["gtb", "gtbank", "guaranty trust bank", "gtco", "guaranty trust"],
  "000014": ["access", "access diamond", "diamond bank"],
  "000015": ["zenith"],
  "000016": ["first bank", "firstbank", "fbn", "first bank plc", "first bank of nigeria plc"],
  "000017": ["wema", "alat", "alat by wema"],
  "000018": ["union bank of nigeria"],
  "000023": ["providus"],
  "100004": ["opay", "opay digital services", "paycom", "o pay"],
  "100033": ["palmpay", "palm pay"],
  "090267": ["kuda", "kuda bank", "kuda mfb", "kuda microfinance"],
  "090405": ["moniepoint", "monie point", "moniepoint mfb", "teamapt"],
  "100002": ["paga"],
};

const institutions: Institution[] = (directory as { nip_code: string; name: string; category: string }[]).map((d) => ({
  code: d.nip_code,
  name: DISPLAY_NAMES[d.nip_code] ?? d.name.replace(/\s+(plc|limited|ltd)\.?$/i, "").trim(),
  officialName: d.name,
  category: d.category,
}));

const byCode = new Map(institutions.map((i) => [i.code, i]));

/** Lowercase letters and digits only, so "Kuda MFB", "KUDA-MFB" and "kuda mfb." compare equal. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Every spelling we accept for an institution, squashed. Never the bare first word of a
 * microfinance bank ("Grace" of "Grace MFB") — that is too often a person's name. */
function spellingsOf(i: Institution): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    const k = squash(s);
    if (k.length >= 3) out.add(k);
  };
  for (const n of [i.officialName, i.name]) {
    add(n);
    const bare = n.replace(/\s+(plc|limited|ltd)\.?$/i, "");
    add(bare);
    add(bare.replace(/microfinance bank/i, "MFB"));
    add(bare.replace(/\bMFB\b/i, "Microfinance Bank"));
    add(bare.replace(/\bMFB\b/i, "Microfinance"));
  }
  for (const a of EXTRA_ALIASES[i.code] ?? []) add(a);
  return [...out];
}

const bySpelling = new Map<string, Institution>();
for (const i of institutions) for (const s of spellingsOf(i)) if (!bySpelling.has(s)) bySpelling.set(s, i);
// Full names only (not aliases), for recognising the cut-off end of one.
const fullNames = institutions.map((i) => ({ i, full: squash(i.officialName.replace(/\s+(plc|limited|ltd)\.?$/i, "")) }));

export function institutionByCode(code: string): Institution | null {
  return byCode.get(code) ?? null;
}

/** The institution a narration segment names exactly ("Kuda MFB", "First Bank of Nigeria"). */
export function institutionNamed(segment: string): Institution | null {
  return bySpelling.get(squash(segment)) ?? null;
}

/**
 * A segment that is the cut-off start or end of a bank's full name — what's left when a wrapped
 * line loses the other half ("Of Nigeria", "First Bank of"). Only returns a match when exactly one
 * institution fits, preferring `hint` (e.g. the bank read off the session ID) when it fits too.
 */
export function institutionFromFragment(segment: string, hint: Institution | null = null): Institution | null {
  const s = squash(segment);
  if (s.length < 6) return null;
  const fits = (full: string) => full !== s && (full.endsWith(s) || full.startsWith(s));
  if (hint && fits(squash(hint.officialName.replace(/\s+(plc|limited|ltd)\.?$/i, "")))) return hint;
  const matches = fullNames.filter(({ full }) => fits(full));
  return matches.length === 1 ? matches[0].i : null;
}

// yymmddHHmmss inside a session ID — checked so a random 30-digit number isn't taken for one.
function plausibleTimestamp(ts: string): boolean {
  const mm = Number(ts.slice(2, 4));
  const dd = Number(ts.slice(4, 6));
  const hh = Number(ts.slice(6, 8));
  const mi = Number(ts.slice(8, 10));
  const ss = Number(ts.slice(10, 12));
  return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 && hh <= 23 && mi <= 59 && ss <= 59;
}

/** The sending institution, read off a NIP session ID (30 digits: 6-digit institution code,
 * yymmddHHmmss, then 12 more) anywhere in the text. */
export function institutionFromSessionId(text: string): Institution | null {
  for (const m of text.matchAll(/(?<!\d)(\d{6})(\d{12})\d{12}(?!\d)/g)) {
    if (!plausibleTimestamp(m[2])) continue;
    const i = byCode.get(m[1]);
    if (i) return i;
  }
  return null;
}
