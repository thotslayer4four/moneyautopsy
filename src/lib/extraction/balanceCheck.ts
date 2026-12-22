import type { NormalizedTransaction, TransactionDirection } from "@/lib/types";
import { counterpartyFields } from "./counterparty";
import { guessMerchant, isCashWithdrawalDescription } from "./normalize";

const TOLERANCE = 1; // naira, for rounding

export interface BalanceCheckResult {
  transactions: NormalizedTransaction[];
  /** Rows whose money-in/money-out was corrected from the running balance. */
  corrected: number;
  /** Most rows disagreed with their columns: the statement's debit/credit columns were read
   * the wrong way round (e.g. a "Money In | Money Out" layout), so every row was flipped. */
  columnsSwapped: boolean;
}

const close = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;

/**
 * Checks every transaction's direction against the running balance, which can't lie: if the
 * balance went up by the amount, the money came in, whatever column it was printed in.
 *
 * Works on statements listed oldest-first or newest-first (worked out from which way the
 * balances chain). A row is only corrected when its own balance change proves it; rows the
 * balance can't speak for (no balance, a fee folded into the change) are left as read — unless
 * most provable rows disagree with their columns, which means the columns themselves were read
 * the wrong way round, and then every row is flipped.
 */
export function reconcileWithBalance(transactions: NormalizedTransaction[]): BalanceCheckResult {
  const unchanged = { transactions, corrected: 0, columnsSwapped: false };
  const n = transactions.length;
  if (n < 3) return unchanged;

  // Which way does the statement run? Oldest-first: each row's balance is the previous row's
  // plus or minus its own amount. Newest-first: plus or minus the previous row's amount.
  let oldestFirst = 0;
  let newestFirst = 0;
  let pairs = 0;
  for (let i = 1; i < n; i++) {
    const a = transactions[i - 1];
    const b = transactions[i];
    if (a.balance === null || b.balance === null) continue;
    pairs++;
    const step = Math.abs(b.balance - a.balance);
    if (close(step, b.amount)) oldestFirst++;
    if (close(step, a.amount)) newestFirst++;
  }
  const best = Math.max(oldestFirst, newestFirst);
  if (pairs < 2 || best < 2 || best < pairs * 0.5 || oldestFirst === newestFirst) return unchanged;
  const ascending = oldestFirst > newestFirst;

  // What each provable row's balance says about its direction.
  const proven: (TransactionDirection | null)[] = transactions.map((t, i) => {
    const before = transactions[ascending ? i - 1 : i + 1];
    if (!before || t.balance === null || before.balance === null) return null;
    const change = t.balance - before.balance;
    if (change === 0 || !close(Math.abs(change), t.amount)) return null;
    return change > 0 ? "in" : "out";
  });

  let agree = 0;
  let disagree = 0;
  proven.forEach((dir, i) => {
    if (dir === null) return;
    if (dir === transactions[i].direction) agree++;
    else disagree++;
  });
  if (disagree === 0) return unchanged;
  const columnsSwapped = disagree > agree;

  let corrected = 0;
  const out = transactions.map((t, i) => {
    const should = proven[i] ?? (columnsSwapped ? (t.direction === "in" ? "out" : "in") : t.direction);
    if (should === t.direction) return t;
    corrected++;
    return withDirection(t, should);
  });
  return { transactions: out, corrected, columnsSwapped };
}

/** The transaction read the other way: direction, type, and the counterparty (whose bank can
 * depend on direction — the NIP session ID names the sender's bank). */
function withDirection(t: NormalizedTransaction, direction: TransactionDirection): NormalizedTransaction {
  let type: NormalizedTransaction["type"] = direction === "in" ? "income" : "expense";
  if (direction === "out" && /transfer|trf|nip/i.test(t.description)) type = "transfer";
  if (direction === "out" && isCashWithdrawalDescription(t.description)) type = "withdrawal";
  return {
    ...t,
    direction,
    type,
    ...counterpartyFields(t.description, t.rawDescription, direction, guessMerchant(t.rawDescription)),
  };
}
