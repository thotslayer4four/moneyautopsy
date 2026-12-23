/**
 * Runs the full extraction -> categorization -> analysis -> report pipeline against the
 * mock statements in /test-fixtures and asserts the behaviors called out in the product
 * spec: transfers aren't blindly categorized, uncertain transactions stay uncertain,
 * recurring subscriptions are detected, and the free/paywall split never leaks locked
 * numbers. Run with `npm run verify:pipeline`.
 */
import fs from "fs";
import path from "path";
import { extractStatement } from "../src/lib/extraction";
import { parseStatementLines, extractPdfLines, isolatePrimaryAccountSection, extractAccountHolderName, type PdfLine } from "../src/lib/extraction/pdf";
import { parseCounterparty } from "../src/lib/extraction/counterparty";
import { reconcileWithBalance } from "../src/lib/extraction/balanceCheck";
import { forgetRememberedProfile, loadRememberedProfile, rememberProfile } from "../src/lib/rememberedProfile";
import { summarizeAnswers } from "../src/app/about-you/steps";
import { institutionFromSessionId, institutionNamed } from "../src/lib/banks";
import { generateReportPdf } from "../src/lib/report/pdf";
import http from "http";
import { createSession, getSession, unlockSession, updateSessionReport } from "../src/lib/session";
import { MAX_UPLOAD_BYTES } from "../src/lib/upload";
import { categorizeTransactions } from "../src/lib/categorization";
import { computeFinancialAnalysis } from "../src/lib/analysis";
import { generateMockInsights } from "../src/lib/llm/mock";
import { buildReport, shapeForStatus } from "../src/lib/report";
import { applyNarrative, buildMoneyPlan, computeIncomeCheck, computePlanView, scenarioFigures } from "../src/lib/plan";
import { answerFollowerIds, recipientKeyFor } from "../src/lib/analysis/helpers";
import { deriveType } from "../src/lib/categorization";
import { namesSelfAfterToFrom, withoutOwnName } from "../src/lib/categorization/selfTransfer";
import { formatNaira } from "../src/lib/format";
import type { UserProfile } from "../src/lib/types";
import {
  checkDiscount,
  claimFreeUse,
  createDiscount,
  deleteDiscount,
  discountedPriceKobo,
  generateCode,
  getUses,
  listDiscounts,
  setDiscountActive,
} from "../src/lib/discounts";
import { reportIdFromReference, updateSessionPayment } from "../src/lib/session";
import { expectedCharge, unlockAfterPayment, unlockReport } from "../src/lib/unlock";
import { readDailyStats, readRecentUnlocks, sumStats } from "../src/lib/stats";
import { createAdminToken, passwordMatches, tokenIsValid } from "../src/lib/adminAuth";

const FIXTURES_DIR = path.join(__dirname, "..", "test-fixtures");

const PROFILE: UserProfile = {
  gender: "female",
  ageRange: "26_30",
  situation: ["employed"],
  livingWith: "alone",
  incomeSources: ["salary", "freelance"],
  primaryIncomeSource: "salary",
  income: "500k_1m",
  goal: "stop_overspending",
  expensesCovered: ["rent", "electricity"],
  supports: ["parents_family"],
  borrowing: "never",
  lending: "sometimes",
  lendingAmount: "10k_50k",
  paysForOthers: "sometimes",
  withdrawsCash: "yes",
  cashMonthly: "10k_25k",
  perceivedOverspending: "food",
};

let failures = 0;

function check(label: string, pass: boolean) {
  console.log(`${pass ? "PASS" : "FAIL"} — ${label}`);
  if (!pass) failures++;
}

async function verifyCsvFixture() {
  console.log("\n== mock-statement-1.csv (salary, food transfers, cash, subscriptions, fees) ==");
  const buffer = fs.readFileSync(path.join(FIXTURES_DIR, "mock-statement-1.csv"));
  const extraction = await extractStatement({ buffer, filename: "mock-statement-1.csv", mimeType: "text/csv" });

  check("extraction found transactions", extraction.transactions.length > 0);
  check("extraction not flagged for review", !extraction.needsReview);

  const categorized = await categorizeTransactions(extraction.transactions, { accountHolderName: extraction.accountHolderName, profile: PROFILE });
  const foodCount = categorized.filter((t) => t.category === "Food").length;

  check("not every transaction is Food (categorization isn't naive)", foodCount < categorized.length);
  check(
    "a no-remark, unknown-recipient transfer never gets wrongly guessed as something specific",
    categorized
      .filter((t) => /TRANSFER TO JOHN ADEYEMI|TRANSFER TO EMEKA/.test(t.rawDescription))
      .every((t) => ["Uncertain", "Transfers", "Other"].includes(t.category))
  );
  check(
    "repeated food-remark transfers to the same recipient resolve to Food via merchant memory",
    categorized.filter((t) => /08031234567/.test(t.rawDescription) && t.category === "Food").length >= 6
  );

  const analysis = computeFinancialAnalysis(categorized, PROFILE);
  check("bank charges detected", analysis.bankCharges > 0);
  check("cash withdrawals detected", analysis.cashWithdrawalCount >= 6);
  check("Netflix detected as a recurring subscription", analysis.potentialSubscriptions.some((s) => /netflix/i.test(s.merchant)));
  check("Uncertain is never reported as the 'actual top category'", analysis.perceivedVsActual.actualTopCategory !== "Uncertain");

  const insights = generateMockInsights(PROFILE, analysis);
  const report = buildReport(analysis, insights);
  const freeShape = shapeForStatus(report, "free");
  const unlockedShape = shapeForStatus(report, "unlocked");

  check("free report never includes the real category breakdown", !("categoryBreakdown" in freeShape));
  check("free report never includes recommendations", !("recommendations" in freeShape));
  check("free report never leaks 'actually spent' or earned income", !("spent" in freeShape.overview) && !("earnedIncome" in freeShape.overview));
  check("free report never leaks highlights or the inflow breakdown", !("highlights" in freeShape) && !("inflowBreakdown" in freeShape));
  check("free report still exposes the true overview numbers", freeShape.overview.totalInflow === analysis.totalInflow);
  check(
    "unlocked report includes the full category breakdown and every teased finding",
    unlockedShape.status === "unlocked" &&
      unlockedShape.categoryBreakdown.length > 0 &&
      unlockedShape.lockedFindings.length === report.lockedFindings.length
  );
}

async function verifyPdfFixture() {
  console.log("\n== mock-statement-1.pdf (text-based PDF extraction) ==");
  const pdfPath = path.join(FIXTURES_DIR, "mock-statement-1.pdf");
  if (!fs.existsSync(pdfPath)) {
    console.log("SKIP — no PDF fixture present");
    return;
  }
  const buffer = fs.readFileSync(pdfPath);
  const extraction = await extractStatement({ buffer, filename: "mock-statement-1.pdf", mimeType: "application/pdf" });

  check("PDF extraction found transactions", extraction.transactions.length > 0);
  check("PDF extraction not flagged for review", !extraction.needsReview);
  check(
    "PDF-extracted descriptions aren't truncated by the amount parser",
    extraction.transactions.every((t) => !/[a-z]{2,}$/i.test(t.rawDescription) || t.rawDescription.length > 5)
  );
}

async function verifyEncryptedPdfFixture() {
  console.log("\n== mock-statement-encrypted.pdf (password-protected PDF) ==");
  const pdfPath = path.join(FIXTURES_DIR, "mock-statement-encrypted.pdf");
  if (!fs.existsSync(pdfPath)) {
    console.log("SKIP — no encrypted PDF fixture present");
    return;
  }
  const buffer = fs.readFileSync(pdfPath);
  const extraction = await extractStatement({ buffer, filename: "mock-statement-encrypted.pdf", mimeType: "application/pdf" });

  check("password-protected PDF is flagged for review, not silently empty", extraction.needsReview);
  check(
    "the error names the password, not a generic 'scanned image' guess",
    extraction.issues.some((i) => /password-protected/i.test(i.message))
  );
}

function anchorLine(date: string, desc: string, amount: string, balance: string): string {
  return `${date} 09:00:00 ${date} ${desc} ${amount} -- ${balance} Mobile 1`;
}

async function verifyAccountSectionSplitting() {
  console.log("\n== multi-page PDFs: a reprinted page header isn't mistaken for a second account ==");

  // A header reprinted at the top of page 2, with only 2 real transactions since the first
  // header — not nearly enough to be a genuine second account's own table.
  const repeatedPageHeader = [
    "Debit Count Credit Count Total Debit Total Credit Opening Balance Closing Balance",
    anchorLine("01 Jun 2026", "Transfer to A", "1,000.00", "99,000.00"),
    anchorLine("02 Jun 2026", "Transfer to B", "1,000.00", "98,000.00"),
    "Debit Count Credit Count Total Debit Total Credit Opening Balance Closing Balance", // page 2's reprint
    anchorLine("03 Jun 2026", "Transfer to C", "1,000.00", "97,000.00"),
    anchorLine("04 Jun 2026", "Transfer to D", "1,000.00", "96,000.00"),
    anchorLine("05 Jun 2026", "Transfer to E", "1,000.00", "95,000.00"),
  ];
  const resultA = isolatePrimaryAccountSection(repeatedPageHeader);
  check("a header reprinted after only a couple of transactions is not treated as a new account", !resultA.truncated && resultA.lines.length === repeatedPageHeader.length);
  const parsedA = parseStatementLines(resultA.lines);
  check("every transaction across both pages is kept", parsedA.transactions.length === 5);

  // A genuine second account (OPay's "Wallet" followed by a "Savings"/OWealth pocket): a full
  // table of its own transactions sits between the two headers.
  const genuineSecondAccount = [
    "Debit Count Credit Count Total Debit Total Credit Opening Balance Closing Balance",
    ...Array.from({ length: 6 }, (_, i) => anchorLine(`0${i + 1} Jun 2026`, `Transfer to ${i}`, "1,000.00", `${99 - i},000.00`)),
    "Debit Count Credit Count Total Debit Total Credit Opening Balance Closing Balance",
    anchorLine("10 Jun 2026", "Savings pocket move", "500.00", "10,000.00"),
    anchorLine("11 Jun 2026", "Savings pocket move", "500.00", "9,500.00"),
  ];
  const resultB = isolatePrimaryAccountSection(genuineSecondAccount);
  check("a header after a full table of its own transactions IS treated as a second account", resultB.truncated);
  const parsedB = parseStatementLines(resultB.lines);
  check("only the first account's transactions are kept", parsedB.transactions.length === 6);
}

// Builds a positioned PDF line from [x, text] pairs, the way extractPdfRows reports them.
function pdfLine(y: number, parts: [number, string][], page = 1): PdfLine {
  const items = parts.map(([x, str]) => ({ x, str, width: str.length * 4.5 }));
  return { y, page, items, text: items.map((i) => i.str).join(" ") };
}

async function verifyWrappedNarrationsAndBanks() {
  console.log("\n== wrapped narrations placed by position, and banks recognised ==");

  // An OPay-style page: the date sits on a row's middle line, its narration wraps above and below.
  // Columns: time 30, value date 110, description 170, debit 330, credit 400, balance 470, channel 540, reference 580.
  const row = (y: number, date: string, desc: string, debit: string, credit: string, balance: string, ref: string) =>
    pdfLine(y, [[30, `${date} 10:00:00`], [110, date], ...(desc ? ([[170, desc]] as [number, string][]) : []), [330, debit], [400, credit], [470, balance], [540, "Mobile"], [580, ref]]);
  const centred: PdfLine[] = [
    pdfLine(760, [[200, "Account Statement"]]),
    pdfLine(700, [[30, "Trans. Time"], [110, "Value Date"], [170, "Description"], [330, "Debit(N)"], [400, "Credit(N)"], [470, "Balance After(N)"], [540, "Channel"], [580, "Transaction Reference"]]),
    pdfLine(680, [[170, "Transfer from Nanshak Jesse Emmanuel | Kuda MFB |"]]),
    row(670, "20 Nov 2026", "", "--", "150,000.00", "150,000.00", "090267261120101950013046096276"),
    pdfLine(660, [[170, "204****276 | Payment"]]),
    pdfLine(644, [[170, "Transfer from YAKTU EMMANUEL | First Bank"]]),
    row(634, "01 Dec 2026", "Of Nigeria | 302****630 | FIPMBFYAKTU EMMANUEL", "--", "35,000.00", "185,000.00", "000016261201105533003222595643"),
    row(614, "02 Dec 2026", "Transfer to ADA OKAFOR | GTBank | 0123456789", "5,000.00", "--", "180,000.00", "261202010201874763111281"),
    pdfLine(604, [[580, "4455"]]), // a wrapped reference number, not narration
    pdfLine(80, [[250, "Page 1 of 1"]]),
  ];
  const { transactions: tx } = parseStatementLines(centred);
  check("every positioned row is parsed", tx.length === 3);
  check(
    "a narration wrapped above and below its date line is put back together",
    tx[0]?.description === "Transfer from Nanshak Jesse Emmanuel | Kuda MFB | 204****276 | Payment"
  );
  check(
    "a wrapped first line isn't dropped when the date line has narration of its own (bank name no longer cut)",
    tx[1]?.description === "Transfer from YAKTU EMMANUEL | First Bank Of Nigeria | 302****630 | FIPMBFYAKTU EMMANUEL"
  );
  check("wrapped reference numbers and page footers never join a narration", !/4455|Page 1/.test(tx.map((t) => t.description).join(" ")));
  check(
    "the counterparty is split into name, bank and account",
    tx[1]?.counterparty?.name === "YAKTU EMMANUEL" && tx[1]?.counterparty?.bank === "First Bank of Nigeria" && tx[1]?.counterparty?.account === "302****630"
  );
  check("the bank is never taken as the name", tx[1]?.merchant === "YAKTU EMMANUEL" && tx[0]?.merchant === "Nanshak Jesse Emmanuel" && tx[0]?.counterparty?.bank === "Kuda");
  check("a remark that only repeats the name behind a routing code is dropped", tx[1]?.counterparty?.remark === null && tx[0]?.counterparty?.remark === "Payment");
  check("a bank written in short ('GTBank') is still recognised", tx[2]?.counterparty?.bank === "GTBank" && tx[2]?.counterparty?.name === "ADA OKAFOR");

  // A statement that prints the date on a row's FIRST line, wrapping downwards.
  const topAligned: PdfLine[] = [
    pdfLine(700, [[30, "Date"], [170, "Narration"], [330, "Debit"], [400, "Credit"], [470, "Balance"]]),
    pdfLine(680, [[30, "05 Dec 2026"], [170, "Transfer to JOHN BELLO | Zenith"], [330, "8,000.00"], [400, "--"], [470, "92,000.00"]]),
    pdfLine(670, [[170, "Bank | 1234567890"]]),
    pdfLine(660, [[170, "| rent"]]),
    pdfLine(644, [[30, "06 Dec 2026"], [170, "POS purchase SHOPRITE"], [330, "2,000.00"], [400, "--"], [470, "90,000.00"]]),
  ];
  const { transactions: top } = parseStatementLines(topAligned);
  check(
    "a narration wrapping below a first-line date stays with its own row",
    top[0]?.description === "Transfer to JOHN BELLO | Zenith Bank | 1234567890 | rent" && top[1]?.description === "POS purchase SHOPRITE"
  );
  check("…and its bank is read from the rejoined name", top[0]?.counterparty?.bank === "Zenith Bank" && top[0]?.counterparty?.remark === "rent");

  // Even when a narration did lose its start, the bank is still recognised.
  const cut = parseCounterparty("Of Nigeria | 302****630", "… 000016261201105533003222595643", "in");
  check("a cut-off bank name is recognised from what's left of it", cut?.bank === "First Bank of Nigeria");
  check("the sending bank is read off a NIP session ID", institutionFromSessionId("Mobile 090267261120101950013046096276")?.name === "Kuda");
  check("a random long number isn't taken for a session ID", institutionFromSessionId("261213010201874763111281") === null);
  check("a microfinance bank's bare first word is not a bank (could be a person)", institutionNamed("Grace") === null && institutionNamed("Kuda MFB")?.name === "Kuda");
}

function verifyRememberedAnswers() {
  console.log("\n== About You answers remembered on this device (only when asked) ==");
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as unknown as { window: unknown }).window = { localStorage };

  check("nothing is remembered unless the person chose it", loadRememberedProfile() === null);
  rememberProfile(PROFILE);
  check("remembered answers come back exactly as given", JSON.stringify(loadRememberedProfile()) === JSON.stringify(PROFILE));

  const key = [...store.keys()][0];
  const saved = JSON.parse(store.get(key)!);
  store.set(key, JSON.stringify({ ...saved, savedAt: Date.now() - 200 * 24 * 60 * 60 * 1000 }));
  check("answers older than about six months are forgotten, not reused", loadRememberedProfile() === null && store.size === 0);

  rememberProfile({ ...PROFILE, expensesCovered: ["rent"], rentAmount: 600000, rentFrequency: "yearly", rentNextDue: "2020-01" } as UserProfile);
  const withPastDate = loadRememberedProfile();
  check("a due date that has already passed is dropped, so it's asked again", !!withPastDate && withPastDate.rentNextDue === undefined && withPastDate.rentAmount === 600000);

  store.set(key, "{not json");
  check("a damaged saved copy is cleared, never crashes the page", loadRememberedProfile() === null && store.size === 0);

  rememberProfile(PROFILE);
  forgetRememberedProfile();
  check("'forget' really removes them", loadRememberedProfile() === null);

  const lines = summarizeAnswers(PROFILE);
  check(
    "the review screen lists each answered question with a readable answer",
    lines.length >= 10 && lines.every((l) => l.question && l.answer && !/_/.test(l.answer)) && lines.some((l) => l.answer === "stop overspending")
  );
  delete (globalThis as unknown as { window?: unknown }).window;
}

// Each of these reproduces something a real OPay statement exposed (with made-up names/amounts).
async function verifyRealStatementLessons() {
  console.log("\n== lessons from a real multi-page OPay statement ==");
  const row = (y: number, page: number, date: string, desc: string, debit: string, credit: string, balance: string) =>
    pdfLine(y, [[56, `${date} 10:00:00`], [123, date], ...(desc ? ([[164, desc]] as [number, string][]) : []), [290, debit], [331, credit], [372, balance], [421, "Mobile"], [461, "261201010100320452049625"]], page);
  const header = (y: number, page: number) =>
    pdfLine(y, [[56, "Trans. Time"], [123, "Value Date"], [164, "Description"], [290, "Debit"], [331, "Credit"], [372, "Balance After"], [421, "Channel"], [461, "Transaction Reference"]], page);

  // The account holder's name shares its line with the account number and address.
  const top = [
    pdfLine(659, [[54, "Account Name"], [220, "Account Number"], [387, "Address"]]),
    pdfLine(649, [[54, "ADA GRACE OBI"], [220, "8100000000"], [387, "12 Some Street, Jos"]]),
  ];
  check("the account holder's name is read even when the number and address share its line", extractAccountHolderName(top) === "ADA GRACE OBI");
  check("…including from plain text", extractAccountHolderName(["Account Name Account Number Address", "ADA GRACE OBI 8100000000 12 Some Street"]) === "ADA GRACE OBI");

  // A second account section whose summary titles come in a different order.
  const sections = [
    "Opening Balance Total Debit Debit Count",
    ...Array.from({ length: 6 }, (_, i) => anchorLine(`0${i + 1} Jun 2026`, `Transfer to ${i}`, "1,000.00", `${99 - i},000.00`)),
    "Savings Account Period: 01 Jun 2026 - 30 Jun 2026",
    "Opening Balance Total Debit Debit Count",
    anchorLine("10 Jun 2026", "Auto-save", "500.00", "10,000.00"),
  ];
  check("a second account section is found whatever order its summary titles are in", isolatePrimaryAccountSection(sections).truncated);

  // Rows broken by a page break, both ways, and a second table's titles further down a page.
  const pages: PdfLine[] = [
    header(511, 1),
    row(496, 1, "01 Dec 2026", "Airtime | MTN", "500.00", "--", "0.00"),
    pdfLine(69, [[164, "Payment to FUEL STATION | OPay |"]], 1),
    row(65, 1, "01 Dec 2026", "", "1,000.00", "--", "0.00"),
    pdfLine(60, [[164, "9552267528 | fuel"]], 1),
    pdfLine(45, [[164, "Transfer from BOLA ADE | First Bank"]], 1), // this row continues on page 2
    row(749, 2, "01 Dec 2026", "Of Nigeria | 302****630", "--", "35,000.00", "35,000.00"),
    pdfLine(734, [[164, "Transfer from CHIKE OBI | First Bank Of Nigeria |"]], 2),
    row(725, 2, "02 Dec 2026", "200****317 | FIPMBCHIKE OBI", "--", "100,000.00", "100,000.00"),
    pdfLine(47, [[164, "Transfer to SAM ODU | OPay |"]], 2),
    row(42, 2, "03 Dec 2026", "", "2,000.00", "--", "0.00"),
    pdfLine(750, [[164, "8146888099 | lunch"]], 3), // …and this row's end is on page 3
    row(735, 3, "04 Dec 2026", "Auto-save to OWealth Balance", "1,000.00", "--", "0.00"),
    pdfLine(720, [[164, "Transfer to JOE ISI | OPay |"]], 3),
    row(711, 3, "05 Dec 2026", "8146888099 | loan", "5,000.00", "--", "0.00"),
    pdfLine(600, [[51, "Savings Account"], [219, "Period:"]], 3),
    header(560, 3), // the savings table's titles, below the wallet rows on the same page
  ];
  const tx = parseStatementLines(pages).transactions;
  const d = (date: string) => tx.find((t) => t.date === date)?.description;
  check("a row whose start is at the bottom of one page and the rest on the next is joined", d("2026-12-01") !== undefined && tx.some((t) => t.description === "Transfer from BOLA ADE | First Bank Of Nigeria | 302****630"));
  check("a row whose end spills onto the next page gets it back", d("2026-12-03") === "Transfer to SAM ODU | OPay | 8146888099 | lunch");
  check("…and the next page's first row doesn't take it", d("2026-12-04") === "Auto-save to OWealth Balance");
  check("a second table's titles lower on a page don't wipe out the rows above them", d("2026-12-05") === "Transfer to JOE ISI | OPay | 8146888099 | loan");

  // Two big transfers that together match a whole bill are not friends' shares of it.
  const pair = await categorizeTransactions(
    parseStatementLines([
      "10 Dec 2026 15:00:00 10 Dec 2026 Transfer to FOUANI NIGERIA LIMITED | Zenith Bank | 1234567890 199,000.00 -- 1,000.00",
      "11 Dec 2026 09:00:00 11 Dec 2026 Transfer from BOLA ADE | First Bank | 302****630 -- 100,000.00 101,000.00",
      "12 Dec 2026 15:00:00 12 Dec 2026 Transfer from TOLU ADE | Access Bank | 001****157 -- 100,000.00 201,000.00",
    ]).transactions,
    { profile: PROFILE }
  );
  check("two transfers covering an entire bill aren't guessed to be friends paying back their share", pair.filter((t) => t.direction === "in").every((t) => t.category !== "Reimbursements"));
}

async function verifyBalanceCheck() {
  console.log("\n== money in vs money out settled by the running balance ==");

  // A "Money In | Money Out" layout (Kuda-style): the parser assumes debit comes first, so on
  // its own it reads every row the wrong way round.
  const moneyInFirst = [
    "01 Dec 2026 Salary ACME LTD 100,000.00 -- 100,000.00",
    "02 Dec 2026 Transfer to ADA OBI -- 20,000.00 80,000.00",
    "03 Dec 2026 Airtime MTN -- 5,000.00 75,000.00",
    "04 Dec 2026 Transfer from TUNDE ALLI 10,000.00 -- 85,000.00",
  ];
  const raw = parseStatementLines(moneyInFirst).transactions;
  check("(without the balance check, a money-in-first layout really is read backwards)", raw[0]?.direction === "out" && raw[1]?.direction === "in");
  const fixed = reconcileWithBalance(raw);
  check(
    "a money-in-first layout is read the right way round, including the first row the balance can't prove",
    fixed.columnsSwapped && fixed.transactions.map((t) => t.direction).join(",") === "in,out,out,in"
  );
  check("a corrected row's type follows its direction", fixed.transactions[0].type === "income" && fixed.transactions[1].type === "transfer");

  const newestFirst = reconcileWithBalance(parseStatementLines([...moneyInFirst].reverse()).transactions);
  check(
    "it works on statements listed newest-first too",
    newestFirst.columnsSwapped && newestFirst.transactions.map((t) => t.direction).join(",") === "in,out,out,in"
  );

  // A correct statement with one misread row: only that row changes.
  const oneOff = parseStatementLines([
    "01 Dec 2026 Opening transfer from ADA -- 100,000.00 100,000.00",
    "02 Dec 2026 Transfer to BOLA 20,000.00 -- 80,000.00",
    "03 Dec 2026 Odd row -- 5,000.00 75,000.00", // printed as a credit, but the balance fell
    "04 Dec 2026 Transfer from TUNDE 10,000.00 -- 85,000.00".replace("10,000.00 --", "-- 10,000.00"),
  ]).transactions;
  const oneFixed = reconcileWithBalance(oneOff);
  check("a single row that contradicts the balance is corrected, and only that row", !oneFixed.columnsSwapped && oneFixed.corrected === 1 && oneFixed.transactions[2].direction === "out");

  // Rows the balance can't speak for are left exactly as read.
  const noChain = parseStatementLines([
    "05 Aug 2026 Transfer to A | Bank | 1 3,750.00 -- 0.00",
    "05 Aug 2026 Transfer to B | Bank | 2 5,350.00 -- 0.00",
    "06 Aug 2026 Transfer to C | Bank | 3 1,000.00 -- 0.00",
  ]).transactions;
  check("statements whose balances don't chain are left untouched", reconcileWithBalance(noChain).corrected === 0);
}

async function verifyCategorizationImprovements() {
  console.log("\n== categorization improvements (self-transfer, single-occurrence memory, recurring pattern) ==");

  const memoryLines = [
    "05 Aug 2026 16:55:45 05 Aug 2026 Transfer to FRUTYZ -N- MORE LIMITED | MONIE POINT | 5316426923 | shawarma 3,750.00 -- 0.00 Mobile 111",
    "05 Aug 2026 17:10:45 05 Aug 2026 Transfer to FRUTYZ -N- MORE LIMITED | MONIE POINT | 5316426923 5,350.00 -- 0.00 Mobile 222",
  ];
  const { transactions: memoryTx } = parseStatementLines(memoryLines);
  check("PDF lines keep their time of day", memoryTx[0]?.time === "16:55" && memoryTx[1]?.time === "17:10");
  const memoryResult = await categorizeTransactions(memoryTx, { profile: PROFILE });
  check(
    "a single prior remarked transaction to a recipient informs a later unremarked one to the same recipient",
    memoryResult[1]?.category === "Food" && memoryResult[1]?.categoryConfidence >= 0.6
  );

  const selfTransferLines = [
    "05 Aug 2026 12:51:49 05 Aug 2026 Transfer to EMMANUEL FWANGSHAK JARED | Zenith Bank | 2275374578 706,000.00 -- 0.00 Mobile 333",
  ];
  const { transactions: selfTx } = parseStatementLines(selfTransferLines);
  const selfResult = await categorizeTransactions(selfTx, { accountHolderName: "FWANGSHAK JARED EMMANUEL", profile: PROFILE });
  check(
    "a transfer to the account holder's own (reordered) name is recognized as a self-transfer",
    selfResult[0]?.category === "Transfers" && selfResult[0]?.categoryConfidence >= 0.85
  );

  // A NIP session ID starts with the sending bank's code and the date ("090267" Kuda + "261120…"),
  // so every Kuda credit in late November once shared the same fake "phone" 09026726112 and was
  // merged into one question. Different senders must stay separate; the same sender still groups.
  const kudaLines = [
    "20 Nov 2026 11:19:50 20 Nov 2026 Transfer from Nanshak Jesse Emmanuel | Kuda MFB | 204****276 -- 150,000.00 150,000.00 Mobile 090267261120101950013046096276",
    "24 Nov 2026 09:12:03 24 Nov 2026 Transfer from Chidi Okeke | Kuda MFB | 201****111 -- 20,000.00 170,000.00 Mobile 090267261124081203019922334455",
    "27 Nov 2026 15:00:00 27 Nov 2026 Transfer from Nanshak Jesse Emmanuel | Kuda MFB | 204****276 -- 5,000.00 175,000.00 Mobile 090267261127140000011111222233",
  ];
  const kudaKeys = parseStatementLines(kudaLines).transactions.map(recipientKeyFor);
  check(
    "credits from different senders at the same bank are never merged by their transfer references",
    kudaKeys[0] !== kudaKeys[1] && kudaKeys[0] === kudaKeys[2]
  );

  // OPay funding a payment from OWealth: a credit that takes the empty wallet to exactly the
  // payment amount, then the payment itself. The credit must not read as income, and the
  // digits inside its long transaction reference must not read as a phone number.
  const pocketFundingLines = [
    "13 Dec 2026 14:05:27 13 Dec 2026 Withdrawal and Payment -- 97,011.25 97,011.25 Mobile 261213010201874763111281",
    "13 Dec 2026 14:05:28 13 Dec 2026 Transfer to ADA OKAFOR | GTBank | 0123456789 97,011.25 -- 0.00 Mobile 261213010201874763111282",
  ];
  const { transactions: pocketTx } = parseStatementLines(pocketFundingLines);
  const pocketResult = await categorizeTransactions(pocketTx, { profile: PROFILE });
  check(
    "OPay's 'Withdrawal and Payment' credit is an own-pocket move (OWealth), not income",
    pocketResult[0]?.direction === "in" && pocketResult[0]?.category === "Transfers" && pocketResult[0]?.subtype === "wallet_pocket"
  );
  check(
    "digits inside a long transaction reference are never read as a phone number",
    !recipientKeyFor(pocketResult[0]).startsWith("phone:") && recipientKeyFor(pocketResult[1]) !== "phone:01020187476"
  );

  // Access Bank appends the beneficiary's name — the account holder's own — to transfers it sends.
  // Someone else paying you must not read as a transfer to yourself (it hid real income).
  const beneficiaryNamed = parseStatementLines([
    "12 Dec 2026 15:57:18 12 Dec 2026 Transfer from NANA HAUWA OKAFOR | Access Bank | 001****157 | MOBILE TRF TO PAY Apk website FWANGSHAK JARED EMMANUEL -- 100,000.00 100,000.00 Mobile 000014261212155718216418834742",
  ]).transactions;
  const beneficiaryResult = await categorizeTransactions(beneficiaryNamed, { accountHolderName: "FWANGSHAK JARED EMMANUEL", profile: PROFILE });
  check(
    "a credit from someone else that names you as the beneficiary is not a self-transfer",
    beneficiaryResult[0]?.subtype !== "own_account" && beneficiaryResult[0]?.category !== "Transfers"
  );

  check(
    "your own name is taken out before keyword rules read a narration, but a stranger sharing one name keeps theirs",
    withoutOwnName("MOBILE TRF TO PAY website FWANGSHAK JARED EMMANUEL", "FWANGSHAK JARED EMMANUEL") === "MOBILE TRF TO PAY website" &&
      withoutOwnName("Transfer to EMMANUEL OKON | rent", "FWANGSHAK JARED EMMANUEL") === "Transfer to EMMANUEL OKON | rent"
  );
  check(
    "in free text, only your name right after 'to'/'from' makes it a transfer to yourself",
    namesSelfAfterToFrom("NIP TRANSFER FROM EMMANUEL FWANGSHAK JARED", "FWANGSHAK JARED EMMANUEL") &&
      !namesSelfAfterToFrom("NIP CR ADA OBI FWANGSHAK JARED EMMANUEL", "FWANGSHAK JARED EMMANUEL")
  );

  const recurringLines = [
    "01 Jun 2026 09:00:00 01 Jun 2026 Transfer to ABUBAKAR SANI | OPay | 8100000001 15,000.00 -- 0.00 Mobile 444",
    "01 Jul 2026 09:00:00 01 Jul 2026 Transfer to ABUBAKAR SANI | OPay | 8100000001 15,200.00 -- 0.00 Mobile 555",
    "01 Aug 2026 09:00:00 01 Aug 2026 Transfer to ABUBAKAR SANI | OPay | 8100000001 14,900.00 -- 0.00 Mobile 666",
  ];
  const { transactions: recurringTx } = parseStatementLines(recurringLines);
  const recurringResult = await categorizeTransactions(recurringTx, { profile: PROFILE });
  check(
    "a tightly recurring, unlabeled transfer to the same recipient is inferred as a bill-like pattern",
    recurringResult.every((t) => t.category === "Bills" && t.categoryConfidence >= 0.6)
  );
}

async function verifyBankChargeSanity() {
  console.log("\n== bank charges: a big payment can't masquerade as a small fee ==");
  const csv = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"TRANSFER TO ABC SCHOOL OF NURSING | processing fee",120000,,880000',
    '02-Mar-2024,"TRANSFER TO XYZ VENTURES | VAT on service invoice #2201",85000,,795000',
    '03-Mar-2024,"SMS ALERT CHARGE",25,,794975',
    '04-Mar-2024,"ACCOUNT MAINTENANCE FEE",18000,,776975',
    '05-Mar-2024,"ACCOUNT MAINTENANCE CHARGE",25000,,751975',
  ].join("\n");
  const extraction = await extractStatement({ buffer: Buffer.from(csv), filename: "fees.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const cat = (text: string) => txs.find((t) => t.rawDescription.includes(text))?.category;

  check("a ₦120,000 'processing fee' is never a bank charge — it's a real payment, not a fee", cat("SCHOOL OF NURSING") !== "Banking fees");
  check("a ₦85,000 'VAT on...' invoice payment is never a bank charge", cat("XYZ VENTURES") !== "Banking fees");
  check("tiny real fees (an SMS alert) still count as bank charges", cat("SMS ALERT") === "Banking fees");
  check("a ₦18,000 fee-worded charge, still under the sanity ceiling, counts as a bank charge", cat("ACCOUNT MAINTENANCE FEE") === "Banking fees");
  check("a ₦25,000 fee-worded charge, over the ceiling, does not", cat("ACCOUNT MAINTENANCE CHARGE") !== "Banking fees");

  const analysis = computeFinancialAnalysis(txs, PROFILE);
  check(
    "the reported bank-charge total excludes the two large payments entirely — nowhere near ₦205,000",
    analysis.bankCharges === 25 + 18000 && analysis.bankCharges < 120000
  );
}

async function verifyNigerianFixture() {
  console.log("\n== mock-statement-2.csv (Nigerian transaction intelligence) ==");
  const buffer = fs.readFileSync(path.join(FIXTURES_DIR, "mock-statement-2.csv"));
  const extraction = await extractStatement({ buffer, filename: "mock-statement-2.csv", mimeType: "text/csv" });
  check("fixture extracted cleanly", extraction.transactions.length === 44 && !extraction.needsReview);

  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const find = (text: string, direction?: "in" | "out") =>
    txs.find((t) => t.rawDescription.includes(text) && (!direction || t.direction === direction));
  const analysis = computeFinancialAnalysis(txs, PROFILE);

  // Rail is not purpose
  const nipFood = find("NIP TRANSFER TO ABC RESTAURANT");
  check("NIP transfer to a restaurant is Food (rail: nip), not 'Transfers'", nipFood?.category === "Food" && nipFood.paymentMethod === "nip");
  const paystackFood = find("PAYSTACK*ABC RESTAURANT");
  check(
    "Paystack payment keeps Paystack as processor and the restaurant as merchant, category Food",
    paystackFood?.category === "Food" && paystackFood.paymentProcessor === "Paystack" && !!paystackFood.merchant && !/paystack/i.test(paystackFood.merchant)
  );
  const paystackBet = find("PAYSTACK*BET9JA");
  check("betting through a payment processor is still Betting", paystackBet?.category === "Betting" && paystackBet.paymentProcessor === "Paystack");

  // Betting
  check("betting: 6 deposits, ₦22,000 in, ₦12,000 back, ₦10,000 net", analysis.betting?.depositCount === 6 && analysis.betting.netResult === -10000 && analysis.betting.deposited === 22000 && analysis.betting.withdrawn === 12000 && analysis.betting.netOutflow === 10000);
  check("betting withdrawals are not income", find("BET9JA WITHDRAWAL")?.category === "Betting" && analysis.earnedIncome === 400000);

  // Data / airtime
  check("data purchases (4, ₦6,500) are their own category", analysis.dataAirtime?.dataCount === 4 && analysis.dataAirtime.dataTotal === 6500);
  const bareMtn = txs.find((t) => t.rawDescription.trim() === "MTN");
  check("a bare telecom-provider line is a weak airtime guess, not a confident one", bareMtn?.category === "Airtime" && bareMtn.categoryConfidence < 0.6);

  // Savings / investments / loans: moved, not spent
  check("savings and investments are Savings/Investments, never spending", find("PIGGYVEST SAVINGS")?.category === "Savings" && find("COWRYWISE")?.category === "Investments");
  check("money coming back from savings is not income", find("PIGGYVEST WITHDRAWAL")?.category === "Savings" && find("PIGGYVEST WITHDRAWAL")?.direction === "in");
  check("savings/investments totals are tracked separately", analysis.savings.savedOut === 50000 && analysis.savings.investedOut === 30000 && analysis.savings.netSaved === 60000);
  check("loans: ₦50,000 borrowed, ₦20,000 repaid — neither income nor spending", analysis.loans.borrowed === 50000 && analysis.loans.repaid === 20000);
  const bettingReturned = Math.min(analysis.betting?.deposited ?? 0, analysis.betting?.withdrawn ?? 0);
  check(
    "outflow splits cleanly into spent / support / moved / unexplained (net of betting withdrawn and friends paying back a shared expense)",
    analysis.outflowSplit.spent + analysis.outflowSplit.support + analysis.outflowSplit.moved + analysis.outflowSplit.uncertain === analysis.totalOutflow - bettingReturned - analysis.reimbursements.received
  );
  check("savings, investments, loans and reversals sit under 'moved', not 'spent'", analysis.outflowSplit.moved >= 50000 + 30000 + 20000 + 50000);

  // Reversals
  const reversedDebit = txs.find((t) => t.rawDescription === "TRANSFER TO XYZ VENTURES");
  const reversalCredit = find("REVERSAL TRANSFER TO XYZ");
  check(
    "a debit and its reversal are paired and both excluded from spending",
    reversedDebit?.category === "Refunds" && reversalCredit?.category === "Refunds" && reversedDebit.relatedTransactionId === reversalCredit.id
  );

  // POS is never cash
  const pos1 = find("POS PURCHASE 2XY93");
  check("an unidentifiable POS payment stays Uncertain and is never guessed as cash", pos1?.category === "Uncertain" && analysis.cashWithdrawalCount === 1);
  check("ambiguous POS spending is reported separately", analysis.ambiguousPos.count >= 2);
  check("an explicit ATM withdrawal is Cash", find("ATM WITHDRAWAL")?.category === "Cash");

  // Fees
  check("bank charges (NIP charge, VAT, stamp duty, SMS alert) all roll up to Banking fees", analysis.bankChargeCount === 4);

  // Other Nigerian specifics
  check("electricity + TV are Bills, fuel is Transport, tax is Government", find("IKEDC")?.category === "Bills" && find("DSTV")?.category === "Bills" && find("NNPC")?.category === "Transport" && find("FIRS")?.category === "Government");
  check("Netflix is a subscription, Uber is transport", find("NETFLIX")?.category === "Subscriptions" && find("UBER")?.category === "Transport");

  // Gifts / people / income evidence
  check("money to and from a parent is Gifts & support, not spending or income", find("TRANSFER TO MUM", "out")?.category === "Gifts & support" && find("TRANSFER FROM MUM", "in")?.category === "Gifts & support");
  const john = find("FROM JOHN DOE");
  check("a plain incoming transfer from a person is NOT assumed to be income", !!john && john.category !== "Income" && john.category !== "Food");
  check("only the salary counts as earned income", analysis.earnedIncome === 400000 && analysis.support.receivedGifts === 30000);

  // Reimbursements
  const groupExpense = find("THE PLACE LEKKI");
  const reimbursed = ["CHIDI", "AMA NWOSU", "TUNDE"].map((n) => find(n));
  check(
    "three similar transfers after a big expense are reimbursements linked to it, not income",
    reimbursed.every((t) => t?.category === "Reimbursements" && t.relatedTransactionId === groupExpense?.id)
  );
  check("net burden of the shared expense is computed", analysis.reimbursements.received === 59500 && analysis.reimbursements.netBurden === 500);

  // Questions: individual, big/unusual only, never merged
  const qs = analysis.uncertainBreakdown.questions;
  check("questions are single transactions above the minimum, one per recipient", qs.every((q) => q.amount >= 2000) && new Set(qs.map((q) => q.name)).size === qs.length && qs.every((q) => txs.some((t) => t.id === q.transactionId && t.amount === q.amount)));

  // Structural guarantees
  const INFLOW_OK = ["Income", "Gifts & support", "Loans", "Reimbursements", "Refunds", "Transfers", "Savings", "Investments", "Betting", "Uncertain", "Other"];
  check("incoming money is never labelled with a spending category", txs.filter((t) => t.direction === "in").every((t) => INFLOW_OK.includes(t.category)));
  check("every transaction keeps its raw description and a reason", txs.every((t) => t.rawDescription.length > 0 && t.categoryReason.length > 0));
  check("'top category' is always a real spending category", analysis.perceivedVsActual.actualTopCategory === null || !["Uncertain", "Savings", "Investments", "Loans", "Transfers", "Refunds", "Reimbursements", "Income"].includes(analysis.perceivedVsActual.actualTopCategory));

  const insights = generateMockInsights(PROFILE, analysis);
  check("findings surface betting and data from the data", ["betting", "data-airtime"].every((id) => insights.findings.some((f) => f.id === id)));
}

async function verifyTransportGroceriesAndFronting() {
  console.log("\n== transport/fuel, supermarket abbreviations, paying for someone ==");
  const csv = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"BOLT RIDE 4F2",2000,,98000',
    '02-Mar-2024,"INDRIVE TRIP",1500,,96500',
    '03-Mar-2024,"UBER TRIP 9A",3000,,93500',
    '04-Mar-2024,"POS OANDO OIL AND GAS LEKKI",12000,,81500',
    '05-Mar-2024,"NNPC MEGA STATION FUEL",10000,,71500',
    '06-Mar-2024,"POS SPAR SMKT AJAH",9000,,62500',
    '07-Mar-2024,"POS PRIME CHOICE S/MKT",4000,,58500',
    '08-Mar-2024,"TRANSFER TO GRACE OKON",30000,,28500',
    '09-Mar-2024,"TRANSFER FROM GRACE OKON",,30000,58500',
    '10-Mar-2024,"Auto-save to OWealth Balance",5000,,53500',
    '11-Mar-2024,"OWealth Withdrawal(Transaction Payment)",,5000,58500',
    '12-Mar-2024,"TRANSFER TO 08077778888 | pop corn",1500,,57000',
    '12-Mar-2024,"TRANSFER TO 08099990000 | chow",1200,,55800',
    '13-Mar-2024,"TRANSFER TO 08012345678 | personal expenses",8000,,47800',
  ].join("\n");
  const extraction = await extractStatement({ buffer: Buffer.from(csv), filename: "t.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const cat = (text: string) => txs.find((t) => t.rawDescription.includes(text))?.category;
  check("Bolt, inDrive, Uber, fuel and oil & gas stations are all Transport", ["BOLT", "INDRIVE", "UBER", "OANDO", "NNPC"].every((n) => cat(n) === "Transport"));
  check("'smkt' and 's/mkt' mean supermarket", cat("SPAR SMKT") === "Groceries" && cat("S/MKT") === "Groceries");

  check("everyday food remarks (pop corn, chow) are Food", cat("pop corn") === "Food" && cat("| chow") === "Food");
  check("'personal expenses' is its own category", cat("personal expenses") === "Personal expenses");
  const pocketOut = txs.find((t) => t.rawDescription.includes("Auto-save to OWealth"));
  const pocketIn = txs.find((t) => t.rawDescription.includes("OWealth Withdrawal"));
  check(
    "OPay OWealth moves (both ways) are own-pocket transfers, not savings",
    pocketOut?.category === "Transfers" && pocketIn?.category === "Transfers" && pocketOut.subtype === "wallet_pocket"
  );
  const pocketAnalysis = computeFinancialAnalysis(txs, PROFILE);
  check("wallet pockets are tracked separately and add nothing to savings", pocketAnalysis.walletPockets.movedOut === 5000 && pocketAnalysis.walletPockets.movedIn === 5000 && pocketAnalysis.savings.savedOut === 0);

  // The person says: the ₦30,000 payment was for someone else, and the transfer back was them paying me back.
  const relabelled = txs.map((t) =>
    t.rawDescription === "TRANSFER TO GRACE OKON" || t.rawDescription === "TRANSFER FROM GRACE OKON" ? { ...t, category: "Reimbursements" as const, categoryConfidence: 1 } : t
  );
  const a = computeFinancialAnalysis(relabelled, PROFILE);
  check("paid-for-someone + paid-back nets to zero cost and counts as neither spending nor income", a.reimbursements.netBurden === 0 && a.reimbursements.sharedExpenseTotal === 30000 && a.earnedIncome === 0);
  check("the fronted payment is not counted as spending", a.outflowSplit.spent === 2000 + 1500 + 3000 + 12000 + 10000 + 9000 + 4000 + 1500 + 1200 + 8000);
}

async function verifyQuestionSelection() {
  console.log("\n== 'what was this for' question selection ==");
  const csv = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"NIP TRANSFER TO 08011112222",7000,,93000',
    '01-Mar-2024,"NIP TRANSFER TO 08011112222",50000,,43000',
    '01-Mar-2024,"NIP TRANSFER TO 08011112222",6000,,37000',
    '02-Mar-2024,"NIP TRANSFER TO 08033334444",1000,,36000',
    '03-Mar-2024,"NIP TRANSFER TO 08055556666",120000,,-84000',
  ].join("\n");
  const extraction = await extractStatement({ buffer: Buffer.from(csv), filename: "q.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const a = computeFinancialAnalysis(txs, PROFILE);
  const qs = a.uncertainBreakdown.questions;
  const same = qs.find((q) => q.name.includes("08011112222") || q.description.includes("08011112222"));
  check("three same-day payments to one number become ONE question about the largest, not a ₦63,000 blob", qs.filter((q) => q.description.includes("08011112222")).length === 1 && same?.amount === 50000 && same.followers === 2);
  check("the biggest unexplained payment is asked first", qs[0]?.amount === 120000);
  check("a ₦1,000 payment is not worth asking about", !qs.some((q) => q.amount === 1000) && a.uncertainBreakdown.notAsked.out.count === 1);

  // When we have no name at all, the question is labelled by what we do have — a phone or
  // account number, said plainly — never a bare, unexplained string of digits.
  check("a recipient we only know by phone number is labelled 'Phone ...', not a bare number", same?.name === "Phone 08011112222");
  check("the full original narration travels through untouched, exactly as the statement printed it", same?.rawDescription === "NIP TRANSFER TO 08011112222");
}

async function verifyFullNarrationOnQuestions() {
  console.log("\n== 'what was this for' shows the full narration, not a shortened one ==");
  // A realistic multi-segment PDF line: counterparty name, bank name and account number, no
  // remark — everything a person needs to recognise it themselves.
  const lines = [
    "10 Aug 2026 09:15:00 10 Aug 2026 Transfer to CHIDINMA OKORO EZE | Guaranty Trust Bank | 0123456789 45,000.00 -- 0.00 Mobile 555",
  ];
  const { transactions: rawTx } = parseStatementLines(lines);
  check(
    "extraction keeps the full bank name and account number in rawDescription",
    rawTx[0]?.rawDescription.includes("Guaranty Trust Bank") && rawTx[0]?.rawDescription.includes("0123456789")
  );

  const txs = await categorizeTransactions(rawTx, { profile: PROFILE });
  const a = computeFinancialAnalysis(txs, PROFILE);
  const q = [...a.uncertainBreakdown.questions, ...a.uncertainBreakdown.topRecipients].length
    ? a.uncertainBreakdown.questions.find((x) => x.rawDescription.includes("CHIDINMA"))
    : undefined;
  check(
    "the question built from it keeps that same full text — the bank name and account number are still there for the person to check against their own app",
    !!q && q.rawDescription.includes("Guaranty Trust Bank") && q.rawDescription.includes("0123456789") && q.rawDescription.includes("CHIDINMA OKORO EZE")
  );
}

async function verifyBettingProfit() {
  console.log("\n== betting: coming out ahead ==");
  const csv = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"SPORTYBET FUNDING",8000,,92000',
    '02-Mar-2024,"SPORTYBET FUNDING",9000,,83000',
    '03-Mar-2024,"BET9JA DEPOSIT",9362,,73638',
    '04-Mar-2024,"SPORTYBET WITHDRAWAL",,28000,101638',
  ].join("\n");
  const extraction = await extractStatement({ buffer: Buffer.from(csv), filename: "b.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const a = computeFinancialAnalysis(txs, PROFILE);
  check("₦26,362 in and ₦28,000 out is a ₦1,638 betting profit", a.betting?.netResult === 1638 && a.betting.netOutflow === 0);
  const finding = generateMockInsights(PROFILE, a).findings.find((f) => f.id === "betting");
  check("the betting finding says they came out ahead, not '₦0 cost'", !!finding && /ahead/.test(finding.title) && /1,638/.test(finding.summary));
  check("betting profit stays out of earned income", a.earnedIncome === 0);
  check("a profit gets the 'ahead' tier and its tagline appears on the finding", a.betting?.tier === "ahead" && !!finding && finding.summary.includes(a.betting.tagline));

  const heavyCsv = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"SALARY PAYMENT ACME LTD",,300000,400000',
    '02-Mar-2024,"SPORTYBET FUNDING",60000,,340000',
    '03-Mar-2024,"SPORTYBET FUNDING",50000,,290000',
    '04-Mar-2024,"BET9JA DEPOSIT",30000,,260000',
  ].join("\n");
  const heavyEx = await extractStatement({ buffer: Buffer.from(heavyCsv), filename: "h.csv", mimeType: "text/csv" });
  const heavyA = computeFinancialAnalysis(await categorizeTransactions(heavyEx.transactions, { profile: PROFILE }), PROFILE);
  const heavyFinding = generateMockInsights(PROFILE, heavyA).findings.find((f) => f.id === "betting");
  check("a ₦140,000 net betting loss is 'severe' and gets sharp slang on the finding", heavyA.betting?.tier === "severe" && !!heavyFinding && heavyFinding.summary.includes(heavyA.betting.tagline));
}

async function verifyBehavior() {
  console.log("\n== mock-statement-3.csv (balance, timing, ledger, fees, price creep) ==");
  const buffer = fs.readFileSync(path.join(FIXTURES_DIR, "mock-statement-3.csv"));
  const extraction = await extractStatement({ buffer, filename: "mock-statement-3.csv", mimeType: "text/csv" });
  check("timestamps are read off the statement", extraction.transactions.length === 65 && extraction.transactions.every((t) => !!t.time));
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  const a = computeFinancialAnalysis(txs, PROFILE);

  const bal = a.balance;
  check("balance: money runs low a few days after each payday", !!bal?.runway && bal.runway.events >= 2 && bal.runway.medianDays >= 2 && bal.runway.medianDays <= 6);
  check("balance: days under the floor and the low point are found", !!bal && bal.daysBelowFloor >= 1 && bal.lowest.balance < 5000 && bal.series.length > 5);

  const tp = a.timePatterns;
  check("time: four betting deposits in 50 minutes is one session", tp?.betting?.sessions.count === 1 && tp.betting.sessions.largest?.deposits === 4 && tp.betting.sessions.largest.spanMinutes === 50);
  check("time: late-night spending is counted", !!tp?.lateNight && tp.lateNight.count >= 6);
  check("rituals: Friday food is spotted", tp?.rituals[0]?.weekday === "Fri" && tp.rituals[0].category === "Food" && tp.rituals[0].count >= 6);

  const led = a.ledger[0];
  check("ledger: net flow with one person is computed (₦90,000 sent, ₦10,000 back)", !!led && /CHIDI/i.test(led.name) && led.sent === 90000 && led.received === 10000 && led.net === -80000);
  check("fees: small transfers and the typical per-transfer fee are found", !!a.feeEfficiency && a.feeEfficiency.smallTransfers.count >= 10 && a.feeEfficiency.medianFee === 10.75);
  check("price creep: the same data plan going from ₦1,000 to ₦1,300 is caught", a.priceCreep[0]?.category === "Data" && a.priceCreep[0].firstAmount === 1000 && a.priceCreep[0].lastAmount === 1300 && a.priceCreep[0].changePercent === 30);

  // Shareable cards and the PDF export
  const insights3 = generateMockInsights(PROFILE, a);
  const report3 = buildReport(a, insights3);
  const cardIds = report3.shareCards.map((c) => c.id);
  check("share cards are built for betting, fees, people, runway and a summary", ["betting", "bank-charges", "people", "runway", "summary"].every((id) => cardIds.includes(id)));
  const allCardText = JSON.stringify(report3.shareCards);
  check("share cards carry only figures — no recipient names or narrations", !/CHIDI|OKAFOR|SHOPRITE|ACME|08033311111/i.test(allCardText));
  check("cards that lead with an amount offer a masked version for sharing without naira figures", report3.shareCards.filter((c) => /₦/.test(c.big)).every((c) => !!c.bigMasked && !/₦/.test(c.bigMasked)));
  const pdf = await generateReportPdf(report3);
  const pdfLines = (await extractPdfLines(Buffer.from(pdf))).join("\n");
  check("the PDF export is a real, multi-section document", pdf.length > 5000 && /Your money autopsy/.test(pdfLines) && /Where your money actually went/.test(pdfLines) && /Your 30-day money reset/.test(pdfLines));
  check("the PDF keeps the report's actual figures", /400,000/.test(pdfLines) && /page 1 of/i.test(pdfLines));
  fs.writeFileSync(path.join(process.env.PDF_OUT ?? "/tmp", "money-autopsy-sample.pdf"), pdf);

  const ids = generateMockInsights(PROFILE, a).findings.map((f) => f.id);
  check("findings include runway, betting session, ritual, ledger and price creep", ["runway", "betting-sessions", "ritual", "ledger", "price-creep"].every((id) => ids.includes(id)));

  // Honesty: no timestamps -> no time findings; balances that don't follow the amounts -> none either.
  const untimed = computeFinancialAnalysis(await categorizeTransactions((await extractStatement({ buffer: fs.readFileSync(path.join(FIXTURES_DIR, "mock-statement-2.csv")), filename: "x.csv", mimeType: "text/csv" })).transactions, { profile: PROFILE }), PROFILE);
  check("a statement without times gets no time-of-day findings", !untimed.timePatterns?.hasTime && !untimed.timePatterns?.lateNight);
  const sweep = ["Value Date,Narration,Debit,Credit,Balance", ...Array.from({ length: 12 }, (_, i) => `2024-03-${String(i + 1).padStart(2, "0")},"NIP TRANSFER TO 08011112222 x",${1000 + i},,0`)].join("\n");
  const sweepA = computeFinancialAnalysis(await categorizeTransactions((await extractStatement({ buffer: Buffer.from(sweep), filename: "s.csv", mimeType: "text/csv" })).transactions, { profile: PROFILE }), PROFILE);
  check("balances that don't follow from the amounts (e.g. a swept wallet) produce no balance findings", sweepA.balance === null);
}

function csvOf(rows: [string, number][]): string {
  let balance = 1_000_000;
  return [
    "Value Date,Narration,Debit,Credit,Balance",
    ...rows.map(([narration, debit], i) => {
      balance -= debit;
      return `2024-03-${String((i % 27) + 1).padStart(2, "0")},"${narration}",${debit},,${balance}`;
    }),
  ].join("\n");
}

async function questionsFor(rows: [string, number][]) {
  const extraction = await extractStatement({ buffer: Buffer.from(csvOf(rows)), filename: "m.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile: PROFILE });
  return computeFinancialAnalysis(txs, PROFILE).uncertainBreakdown;
}

async function verifyMateriality() {
  console.log("\n== 'what was this for': only ask what matters ==");
  const food: [string, number][] = Array.from({ length: 8 }, () => ["NIP TRANSFER TO 08011110000 food", 10000]);

  const small = await questionsFor([...Array.from({ length: 10 }, () => ["NIP TRANSFER TO 08011110000 food", 10000] as [string, number]), ["NIP TRANSFER TO 08099990001", 5000]]);
  check("unexplained money under 10% of the total is not worth asking about", small.questions.length === 0);

  const covered = await questionsFor([...food, ["NIP TRANSFER TO 08099990001", 9000], ["NIP TRANSFER TO 08099990002", 2500], ["NIP TRANSFER TO 08099990003", 2200]]);
  check("stops asking once the questions cover ~80% of the unexplained money", covered.questions.length === 2 && covered.questions[0].amount === 9000 && covered.notAsked.out.count === 1 && covered.coverage.out >= 80);

  const impact = await questionsFor([
    ...Array.from({ length: 6 }, () => ["NIP TRANSFER TO 08011110000 food", 10000] as [string, number]),
    ...Array.from({ length: 5 }, () => ["UBER TRIP", 10000] as [string, number]),
    ["NIP TRANSFER TO 08099990001", 12000],
    ["NIP TRANSFER TO 08099990002", 3000],
  ]);
  check("a payment big enough to flip the biggest category is asked, and says why", /which category is your biggest/i.test(impact.questions.find((q) => q.amount === 12000)?.why ?? ""));

  const many = await questionsFor(Array.from({ length: 12 }, (_, i) => [`NIP TRANSFER TO 0809999${String(1000 + i)}`, 5000 + i * 100] as [string, number]));
  check("even with no big items, a large unexplained share still gets questions, capped at 8", many.questions.length >= 3 && many.questions.length <= 8);
  check("each question explains itself and its share", many.questions.every((q) => q.why.length > 0 && q.shareOfUnexplained > 0));
}


type Row = [date: string, narration: string, debit: number, credit: number];

/** A statement from rows, with the running balance worked out so it reads like a real one. */
function statementCsv(rows: Row[], opening: number, withBalance = true): string {
  let balance = opening;
  const lines = ["Value Date,Narration,Debit,Credit,Balance"];
  for (const [date, narration, debit, credit] of rows) {
    balance += credit - debit;
    lines.push(`${date},"${narration}",${debit || ""},${credit || ""},${withBalance ? balance : ""}`);
  }
  return lines.join("\n");
}

async function planFor(rows: Row[], opening: number, profile: UserProfile, withBalance = true) {
  const extraction = await extractStatement({ buffer: Buffer.from(statementCsv(rows, opening, withBalance)), filename: "plan.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile });
  const analysis = computeFinancialAnalysis(txs, profile);
  return { txs, analysis, plan: buildMoneyPlan(txs, profile, analysis, new Date(`${analysis.periodEnd}T12:00:00Z`)), profile };
}

async function verifyIncomeRhythm() {
  console.log("\n== income: rhythm, not calendar months ==");
  const spendRows = (months: string[]) => months.flatMap((m) => [3, 10, 17].map((d) => [`${m}-${String(d).padStart(2, "0")}`, "POS PURCHASE SHOPRITE", 9000, 0] as Row));
  const salary: UserProfile = { ...PROFILE, incomeSources: ["salary"], primaryIncomeSource: "salary", supports: ["no_one"] };
  const incomeOf = async (rows: Row[], profile = salary) => (await planFor(rows.sort((x, y) => x[0].localeCompare(y[0])), 200000, profile)).plan!.income;

  const shifted = await incomeOf([["2026-07-31", "SALARY ACME LTD", 0, 400000], ["2026-09-01", "SALARY ACME LTD", 0, 400000], ["2026-10-01", "SALARY ACME LTD", 0, 400000], ["2026-07-20", "POS PURCHASE SHOPRITE", 5000, 0], ["2026-10-08", "POS PURCHASE SHOPRITE", 5000, 0], ...spendRows(["2026-08", "2026-09"])]);
  check("a payday moved across a month-end is still a steady ₦400,000, not an irregular ₦200,000", shifted.monthly === 400000 && shifted.regularity === "steady");

  const weekly: Row[] = [];
  for (let d = new Date("2026-07-03T00:00:00Z"); d < new Date("2026-09-28T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 7)) weekly.push([d.toISOString().slice(0, 10), "WEEKLY WAGES ACME LTD", 0, 50000]);
  const wages = await incomeOf([...weekly, ...spendRows(["2026-07", "2026-08", "2026-09"])]);
  check("weekly pay is steady, and a month of it is about 4.3 weeks", wages.regularity === "steady" && wages.monthly === 217000);

  const bonus = await incomeOf([["2026-07-25", "SALARY ACME LTD", 0, 400000], ["2026-08-25", "SALARY ACME LTD", 0, 400000], ["2026-08-27", "SALARY ACME LTD BONUS", 0, 250000], ["2026-09-25", "SALARY ACME LTD", 0, 400000], ...spendRows(["2026-07", "2026-08", "2026-09"])]);
  check("a one-off bonus doesn't make a salary irregular, and isn't planned on every month", bonus.regularity === "steady" && bonus.monthly === 400000);
}

async function verifyMoneyPlan() {
  console.log("\n== money plan ==");

  // Three months: a steady ₦400k salary on the 1st, rent, lots of food, a subscription, data, betting.
  const rows: Row[] = [];
  for (const m of ["2024-01", "2024-02", "2024-03"]) {
    rows.push([`${m}-01`, "SALARY PAYMENT ACME LTD", 0, 400000]);
    rows.push([`${m}-02`, "HOUSE RENT PAYMENT", 100000, 0]);
    rows.push([`${m}-05`, "NETFLIX.COM SUBSCRIPTION", 4500, 0]);
    for (let d = 3; d <= 27; d += 2) rows.push([`${m}-${String(d).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 6000, 0]);
    for (const d of ["06", "13", "20", "27"]) rows.push([`${m}-${d}`, "MTN DATA BUNDLE PURCHASE", 5000, 0]);
    for (const d of ["08", "15", "22"]) rows.push([`${m}-${d}`, "SPORTYBET FUNDING", 8000, 0]);
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  const steadyProfile: UserProfile = { ...PROFILE, incomeSources: ["salary"], primaryIncomeSource: "salary", supports: ["no_one"], goal: "save_more" };
  const { txs, analysis, plan } = await planFor(rows, 200000, steadyProfile);

  check("a steady three-month statement gets a plan", !!plan);
  if (!plan) return;
  check("income is the salary that actually arrived (₦400,000), not divided by days", plan.income.monthly === 400000 && plan.income.basis === "statement");
  check("a salary on the same day every month is steady income", plan.income.regularity === "steady");

  const everything = plan.changes.map((c) => c.id);
  for (const [label, ids] of [["as first shown", plan.defaultSelected], ["with every change chosen", everything]] as const) {
    const v = computePlanView(plan, ids);
    const total = v.allocations.reduce((s, a) => s + a.amount, 0);
    check(`allocations add up to the income ${label}`, v.gap > 0 || total === plan.income.monthly);
    check(`percentages add up to 100 ${label}`, v.gap > 0 || v.allocations.reduce((s, a) => s + a.percent, 0) === 100);
  }

  check("every cut is strictly below what they spend now, and its saving is exactly the difference", plan.changes.filter((c) => c.nature === "cut").every((c) => c.monthlyTarget < c.monthlyNow && c.monthlySaving === c.monthlyNow - c.monthlyTarget));
  check("a limit never claims a saving", plan.changes.filter((c) => c.nature === "limit").every((c) => c.monthlySaving === 0));
  check("food shows up as a swap, not a ban", /home|around/i.test(plan.changes.find((c) => c.id === "food")?.proposal ?? "") && !/\bstop\b/i.test(plan.changes.map((c) => c.proposal).join(" ")));
  check("betting is offered but never pre-selected", plan.changes.find((c) => c.id === "betting")?.optional === true && !plan.defaultSelected.includes("betting"));
  check("data is answered with a bigger plan, not a smaller allowance", /bigger plan/i.test(plan.changes.find((c) => c.id === "data")?.proposal ?? ""));
  check("nothing is invented: every change comes from a category that exists in the data", plan.changes.every((c) => analysis.categoryBreakdown.some((b) => b.category === c.category && b.total > 0)));
  check("the plan never counts betting money in as income", plan.income.monthly === 400000);

  const defaultView = computePlanView(plan, plan.defaultSelected);
  check("rules are capped at 4 and reset at 3–5, with no placeholders left in them", defaultView.rules.length <= 4 && defaultView.reset.length >= 3 && defaultView.reset.length <= 5 && ![...defaultView.rules, ...defaultView.reset].some((t) => /[{}]/.test(t)));
  check("no rule is written for something that isn't in the data", !defaultView.rules.some((r) => /cash|lend|helping/i.test(r)));

  const safe = plan.safeToSpend;
  check("safe to spend is produced from a real running balance", !!safe && safe.daily >= 0 && safe.working[0].label === "In your account");
  check("and stops at the next payday when the salary lands on the same day each month", safe?.endsAtPayday === true);
  const stale = buildMoneyPlan(txs, steadyProfile, analysis, new Date("2024-06-30T12:00:00Z"));
  check("safe to spend is withheld, with a reason, when the statement is old", stale?.safeToSpend === null && /newer one/i.test(stale?.safeToSpendNote ?? ""));

  const free = shapeForStatus(buildReport(analysis, generateMockInsights(steadyProfile, analysis), plan), "free");
  const unlocked = shapeForStatus(buildReport(analysis, generateMockInsights(steadyProfile, analysis), plan), "unlocked");
  check("the plan is never sent to a free-status client", !("moneyPlan" in free) && !JSON.stringify(free).includes("safeToSpend"));
  check("it is sent once unlocked", unlocked.status === "unlocked" && !!unlocked.moneyPlan);

  check("'if you cut this by 25%' is plain arithmetic (₦82,000 → ₦20,500 a month, ₦246,000 a year)", scenarioFigures(82000, 25).monthly === 20500 && scenarioFigures(82000, 25).yearly === 246000);

  // ---- the model can only reword: ungrounded amounts and stray placeholders are thrown out ----
  const first = plan.changes[0];
  const good = `Try ${formatNaira(first.monthlyTarget)} a month as a gentle starting point.`;
  const applied = applyNarrative(plan, {
    intro: "Built around your salary and your goal to save more.",
    priority: [...plan.changes.map((c) => c.id)].reverse(),
    texts: {
      [`change.${first.id}.proposal`]: good,
      [`change.${first.id}.why`]: "Because ₦987,654 is a lot of money.",
      [`change.${first.id}.rule`]: "Hold it to {invented}.",
      [`change.${first.id}.reset`]: "x".repeat(400),
    },
  });
  const after = applied.changes.find((c) => c.id === first.id)!;
  check("wording that uses only supplied amounts is kept", after.proposal === good);
  check("wording with an amount the plan never supplied is dropped for the default", after.why === first.why);
  check("wording with an unknown placeholder, or an essay, is dropped too", after.rule === first.rule && after.reset === first.reset);
  check("the model can reorder changes by relevance but never invent one", applied.changes.length === plan.changes.length && applied.changes.every((c) => plan.changes.some((p) => p.id === c.id)) && applied.changes.slice(0, -1).every((c, i) => !c.optional || applied.changes[i + 1].optional));
  check("no wording at all leaves the plan exactly as computed", applyNarrative(plan, null) === plan);

  // ---- irregular income: percentages, not a fixed monthly amount ----
  const freelance: Row[] = [
    ["2024-01-08", "TRANSFER FROM ACME CLIENT invoice payment", 0, 90000],
    ["2024-01-20", "NIP TRANSFER TO 08031234567 food", 40000, 0],
    ["2024-02-24", "TRANSFER FROM ACME CLIENT invoice payment", 0, 300000],
    ["2024-02-26", "NIP TRANSFER TO 08031234567 food", 45000, 0],
    ["2024-03-05", "NIP TRANSFER TO 08031234567 food", 40000, 0],
    ["2024-03-28", "TRANSFER FROM ACME CLIENT invoice payment", 0, 60000],
    ...["2024-01-12", "2024-01-27", "2024-02-06", "2024-02-15", "2024-03-12", "2024-03-20"].map((d) => [d, "NIP TRANSFER TO 08031234567 food", 12000, 0] as Row),
  ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))) as Row[];
  const freelanceProfile: UserProfile = { ...PROFILE, incomeSources: ["freelance"], primaryIncomeSource: "freelance", supports: ["no_one"] };
  const irregular = await planFor(freelance, 100000, freelanceProfile);
  if (irregular.plan) {
    check("freelance income is treated as irregular", irregular.plan.income.regularity === "irregular");
    check("irregular income gets a percentage rule instead of a fixed amount", /goalsPercent/.test(irregular.plan.paydayRule) && !/\{goals\}/.test(irregular.plan.paydayRule));
    const { everyday, fun, buffer, bufferTarget } = irregular.plan.baseline;
    check("irregular income builds a four-week buffer, not two", Math.abs(bufferTarget - ((everyday + fun) / 4.345) * 4) <= 1500 && bufferTarget > 0);
    check("the buffer is built over about three months, not charged every month forever", Math.abs(buffer - bufferTarget / 3) <= 1000);
    const covered = await planFor(freelance, 100000, { ...freelanceProfile, savingsBalance: bufferTarget });
    check("savings that already cover the buffer mean nothing more goes into it", covered.plan?.baseline.buffer === 0 && covered.plan.baseline.bufferCovered === bufferTarget);
  } else {
    check("freelance statement produced a plan", false);
  }

  // ---- nothing to plan on: be honest, don't fabricate ----
  const noIncome = await planFor(
    Array.from({ length: 12 }, (_, i) => [`2024-03-${String(i * 2 + 1).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 5000, 0] as Row),
    500000,
    { ...PROFILE, income: "500k_1m", incomeSources: ["salary"], primaryIncomeSource: "salary" }
  );
  check("with no earnings evidenced, the plan falls back to the stated range and says so", noIncome.plan?.income.basis === "stated" && noIncome.plan.income.monthly === 500000 && (noIncome.plan.assumptions.some((a) => /range you gave/i.test(a))));

  const tooShort = await planFor(
    Array.from({ length: 12 }, (_, i) => [`2024-03-${String(i + 1).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 5000, 0] as Row),
    500000,
    PROFILE
  );
  check("a statement under two weeks long gets no plan rather than a guess", tooShort.plan === null);

  // ---- a monthly salary must never look irregular just because months aren't 30 days ----
  // Paid on the 1st, statement cut on the 3rd → 11th: the old 30-day windows produced an empty
  // last window and called this person irregular.
  const paidMonthly: Row[] = [];
  for (const m of ["02", "03", "04", "05", "06"]) {
    paidMonthly.push([`2024-${m}-01`, "SALARY PAYMENT ACME LTD", 0, 250000]);
    for (const d of ["07", "14", "21"]) paidMonthly.push([`2024-${m}-${d}`, "NIP TRANSFER TO 08031234567 food", 20000, 0]);
  }
  paidMonthly.unshift(["2024-01-03", "NIP TRANSFER TO 08031234567 food", 20000, 0]);
  paidMonthly.push(["2024-06-11", "NIP TRANSFER TO 08031234567 food", 20000, 0]);
  const monthly = await planFor(paidMonthly, 300000, steadyProfile);
  check("a salary paid every month reads as steady, with no phantom empty month", monthly.plan?.income.regularity === "steady" && monthly.plan.income.lowestMonth === 250000 && monthly.plan.income.monthly === 250000);

  // ---- spending more than arrives: never a percentage above 100, and the gap is named ----
  const overspend = await planFor(
    [
      ["2024-01-01", "SALARY PAYMENT ACME LTD", 0, 100000],
      ...Array.from({ length: 24 }, (_, i) => [`2024-01-${String(i + 2).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 15000, 0] as Row),
    ],
    500000,
    steadyProfile
  );
  if (overspend.plan) {
    const v = computePlanView(overspend.plan, overspend.plan.defaultSelected);
    check("spending more than arrives is reported as a gap", v.gap > 0);
    check("…and no allocation percentage passes 100 or fails to add up", v.allocations.every((a) => a.percent <= 100) && v.allocations.reduce((s, a) => s + a.percent, 0) === 100);
    check("…nothing is set aside for goals while there's a gap", v.goals === 0);
  } else {
    check("overspending statement produced a plan", false);
  }

  const noBalance = await planFor(rows, 200000, steadyProfile, false);
  check("without a running balance there is no safe-to-spend number, only a reason", noBalance.plan?.safeToSpend === null && !!noBalance.plan?.safeToSpendNote);
}

async function verifyIncomeCheck() {
  console.log("\n== income check: is this heavy credit your income? ==");
  const lowIncomeProfile: UserProfile = { ...PROFILE, income: "0_50k", incomeSources: ["salary"], primaryIncomeSource: "salary", supports: ["no_one"] };

  // Three months, no salary keyword anywhere: a client pays by plain transfer, in different
  // amounts on different days (so nothing about it looks like a regular payday).
  const rows: Row[] = [
    ["2024-01-05", "NIP TRANSFER FROM CHIDI OKAFOR 08033311111", 0, 200000],
    ["2024-02-21", "NIP TRANSFER FROM CHIDI OKAFOR 08033311111", 0, 340000],
    ["2024-03-09", "NIP TRANSFER FROM CHIDI OKAFOR 08033311111", 0, 90000],
  ];
  for (const m of ["2024-01", "2024-02", "2024-03"]) {
    for (let d = 3; d <= 27; d += 4) rows.push([`${m}-${String(d).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 9000, 0]);
  }
  rows.push(["2024-02-14", "NIP TRANSFER FROM AMAKA NWOSU 08044455555", 0, 6000]);
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  const a = await planFor(rows, 100000, lowIncomeProfile);
  const check1 = computeIncomeCheck(a.txs, lowIncomeProfile, a.analysis);

  check("a plain transfer that is most of the money in is asked about, not assumed to be income", a.analysis.earnedIncome === 0 && !!check1 && check1.questions[0]?.name.length > 0);
  const chidi = check1?.questions[0];
  check("it is one question covering all three credits, worth ₦630,000", chidi?.count === 3 && chidi.total === 630000 && chidi.followers === 2);
  check("it says how much of the money in it is", (chidi?.sharePercent ?? 0) >= 90);
  check("a ₦6,000 credit is too small to ask about", !check1?.questions.some((q) => q.total === 6000));

  // A big credit we decided was NOT income is shown with why, so a wrong rule is one tap to undo.
  const ownMove = {
    ...a.txs.find((t) => t.direction === "in")!,
    id: "own-move",
    amount: 150000,
    category: "Transfers" as const,
    subtype: "own_account",
    categoryReason: "moving money to/from your own name",
  };
  const withOwn = [...a.txs, ownMove];
  const ownCheck = computeIncomeCheck(withOwn, lowIncomeProfile, computeFinancialAnalysis(withOwn, lowIncomeProfile));
  check(
    "a big credit left out of income is listed with the reason, so a wrong call can be undone",
    ownCheck?.notCounted?.[0]?.transactionId === "own-move" && /your own name/.test(ownCheck.notCounted[0].reason)
  );
  const ownAnswered = withOwn.map((t) => (t.id === "own-move" ? { ...t, category: "Income" as const, subtype: null, categoryReason: "you told us what this money was" } : t));
  check(
    "once you say it was income, it leaves that list",
    !computeIncomeCheck(ownAnswered, lowIncomeProfile, computeFinancialAnalysis(ownAnswered, lowIncomeProfile))?.notCounted?.some((c) => c.transactionId === "own-move")
  );
  const onlyMoved = [ownMove, ...a.txs.filter((t) => t.direction === "out")];
  check(
    "even when no credit at all counts as income, the left-out ones are still shown",
    computeIncomeCheck(onlyMoved, lowIncomeProfile, computeFinancialAnalysis(onlyMoved, lowIncomeProfile))?.notCounted?.length === 1
  );
  check("the effect is previewed, and the plan no longer hangs on the ₦25,000 dropdown: it already leans on the average of what arrived (₦227,000) until confirmed", !!chidi && chidi.monthlyBefore === 227000 && chidi.monthlyAfter === 225000 && a.plan?.income.basis === "estimated");

  // The categorizer already recognises regular same-sender deposits as income; those aren't re-asked.
  const regular = await planFor(
    ["2024-01-05", "2024-02-05", "2024-03-05"].map((d) => [d, "NIP TRANSFER FROM CHIDI OKAFOR 08033311111", 0, 200000] as Row).concat(
      Array.from({ length: 10 }, (_, i) => [`2024-02-${String(i + 8).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 4000, 0] as Row)
    ).sort((x, y) => x[0].localeCompare(y[0])),
    100000, lowIncomeProfile);
  check("a regular same-sender deposit the categorizer already calls income isn't questioned", computeIncomeCheck(regular.txs, lowIncomeProfile, regular.analysis) === null);

  // Answering "income": every credit from that sender follows, and it is never asked again.
  const target = a.txs.find((t) => t.id === chidi!.transactionId)!;
  const followers = answerFollowerIds(a.txs, target);
  check("the answer follows to the other credits from the same sender", followers.length === 2 && (chidi?.coversTransactionIds.length ?? 0) === 3);
  const covered = new Set(chidi!.coversTransactionIds);
  const answered = a.txs.map((t) => {
    if (!covered.has(t.id)) return t;
    const r = { ...t, category: "Income" as const, categoryConfidence: 1, categoryReason: "you told us what this money was" };
    return { ...r, type: deriveType(r) };
  });
  const analysisAfter = computeFinancialAnalysis(answered, lowIncomeProfile);
  const planAfter = buildMoneyPlan(answered, lowIncomeProfile, analysisAfter, new Date(`${analysisAfter.periodEnd}T12:00:00Z`));
  check("once confirmed, the plan really does work from that income, averaged because it has no rhythm", planAfter?.income.monthly === 225000 && planAfter.income.basis === "statement" && planAfter.income.regularity === "irregular");
  check("a confirmed income is never asked about again", !computeIncomeCheck(answered, lowIncomeProfile, analysisAfter)?.questions.some((q) => q.transactionId === chidi!.transactionId));

  // Answering "something else" is remembered too: it isn't re-asked as a gift, and isn't income.
  const gifted = a.txs.map((t) => {
    if (!covered.has(t.id)) return t;
    const r = { ...t, category: "Gifts & support" as const, categoryConfidence: 1, categoryReason: "you told us what this money was" };
    return { ...r, type: deriveType(r) };
  });
  const giftedAnalysis = computeFinancialAnalysis(gifted, lowIncomeProfile);
  check("an answer of 'something else' is not asked again either", !computeIncomeCheck(gifted, lowIncomeProfile, giftedAnalysis)?.questions.some((q) => covered.has(q.transactionId)));
  check("…and it does not become income", giftedAnalysis.earnedIncome === 0);

  // Confidently labelled income is never asked about.
  const salaried = await planFor(
    [["2024-01-01", "SALARY PAYMENT ACME LTD", 0, 500000], ["2024-02-01", "SALARY PAYMENT ACME LTD", 0, 500000], ["2024-03-01", "SALARY PAYMENT ACME LTD", 0, 500000],
     ...Array.from({ length: 12 }, (_, i) => [`2024-02-${String(i + 2).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 5000, 0] as Row)].sort((x, y) => String(x[0]).localeCompare(String(y[0]))) as Row[],
    100000, PROFILE);
  check("a salary we recognise is never questioned", computeIncomeCheck(salaried.txs, PROFILE, salaried.analysis) === null);

  // Weight: a ₦90k credit is ~5.7% of the money in — under the 10% bar normally, over the 5% bar when spending outruns income.
  const base: Row[] = [
    ["2024-01-01", "SALARY PAYMENT ACME LTD", 0, 500000],
    ["2024-02-01", "SALARY PAYMENT ACME LTD", 0, 500000],
    ["2024-02-10", "NIP TRANSFER FROM AMAKA NWOSU 08044455555", 0, 90000],
    ["2024-03-01", "SALARY PAYMENT ACME LTD", 0, 500000],
    ...Array.from({ length: 12 }, (_, i) => [`2024-02-${String(i + 12).padStart(2, "0")}`, "NIP TRANSFER TO 08031234567 food", 5000, 0] as Row),
  ];
  const calm = await planFor([...base].sort((x, y) => x[0].localeCompare(y[0])), 100000, PROFILE);
  check("a ~5.7% credit is not asked about when spending is under control", computeIncomeCheck(calm.txs, PROFILE, calm.analysis) === null);
  const stretched = await planFor(
    [...base, ["2024-03-05", "NIP TRANSFER TO 08031234567 food", 2000000, 0] as Row].sort((x, y) => x[0].localeCompare(y[0])),
    3000000, PROFILE);
  const stretchedCheck = computeIncomeCheck(stretched.txs, PROFILE, stretched.analysis);
  check("when spending is well above the income we can confirm, the same credit is asked about", stretchedCheck?.overspending === true && !!stretchedCheck.questions.some((q) => q.total === 90000));

  // It never leaks to a free client.
  const free = shapeForStatus(buildReport(a.analysis, generateMockInsights(lowIncomeProfile, a.analysis), a.plan, check1), "free");
  check("income questions are only sent once unlocked", !("incomeCheck" in free));
}

async function verifySessionStore() {
  console.log("\n== shared session store (Redis REST) + upload limit ==");
  // A tiny stand-in for Upstash's REST API: POST a JSON command array, get {result}.
  const data = new Map<string, { value: string; ex: number }>();
  const commands: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.headers.authorization !== "Bearer test-token") {
        res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const [cmd, key, value, , ex] = JSON.parse(body);
      commands.push(cmd);
      let result: unknown = null;
      if (cmd === "SET") {
        data.set(key, { value, ex: Number(ex) });
        result = "OK";
      } else if (cmd === "GET") result = data.get(key)?.value ?? null;
      else if (cmd === "DEL") result = data.delete(key) ? 1 : 0;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${port}`;
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";

  try {
    const txs = await categorizeTransactions((await extractStatement({ buffer: fs.readFileSync(path.join(FIXTURES_DIR, "mock-statement-3.csv")), filename: "x.csv", mimeType: "text/csv" })).transactions, { profile: PROFILE });
    const a = computeFinancialAnalysis(txs, PROFILE);
    const insights = generateMockInsights(PROFILE, a);
    const report = buildReport(a, insights);

    await createSession(report, PROFILE, txs, insights, null);
    const stored = data.get(`money-autopsy:session:${report.id}`);
    check("a session is written to the shared store with an expiry of at most two hours", !!stored && stored.ex > 0 && stored.ex <= 7200);
    check("the stored record is compressed well below its raw JSON size", !!stored && stored.value.length < JSON.stringify({ report, txs }).length / 2);

    const read = await getSession(report.id);
    check("any server instance can read it back (state lives in the store, not in process memory)", read?.report.id === report.id && read.transactions.length === txs.length && read.status === "free");

    await unlockSession(report.id);
    const afterUnlock = await getSession(report.id);
    check("unlocking (payment) is visible to the next request, wherever it lands", afterUnlock?.status === "unlocked" && afterUnlock.report.status === "unlocked");

    await updateSessionReport(report.id, txs.slice(0, 10), report);
    check("updates persist and keep the unlocked status", (await getSession(report.id))?.transactions.length === 10 && (await getSession(report.id))?.status === "unlocked");

    // Expiry: a record older than two hours is treated as gone even if Redis still holds it.
    const old = await getSession(report.id);
    if (old) {
      old.createdAt = Date.now() - 3 * 60 * 60 * 1000;
      data.set(`money-autopsy:session:${report.id}`, { value: (await import("zlib")).gzipSync(JSON.stringify(old)).toString("base64"), ex: 60 });
    }
    check("a session past its two hours is treated as expired", (await getSession(report.id)) === undefined);
    check("an unknown id is simply not found", (await getSession("does-not-exist")) === undefined);
  } finally {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    server.close();
  }

  check("the upload limit sits under Vercel's 4.5 MB request cap, with headroom", MAX_UPLOAD_BYTES === 4_500_000 && MAX_UPLOAD_BYTES < 4.5 * 1024 * 1024);
}

async function incomePlanFor(rows: [string, string, number, number][], profile: UserProfile) {
  let balance = 500_000;
  const csv = [
    "Value Date,Narration,Debit,Credit,Balance",
    ...rows.map(([date, narration, debit, credit]) => {
      balance += credit - debit;
      return `${date},"${narration}",${debit || ""},${credit || ""},${balance}`;
    }),
  ].join("\n");
  const extraction = await extractStatement({ buffer: Buffer.from(csv), filename: "p.csv", mimeType: "text/csv" });
  const txs = await categorizeTransactions(extraction.transactions, { profile });
  return buildMoneyPlan(txs, profile, computeFinancialAnalysis(txs, profile));
}

async function verifyIncomeFollowsStatement() {
  console.log("\n== money plan: income follows the statement, not the dropdown ==");
  const spend: [string, string, number, number][] = Array.from({ length: 18 }, (_, i) => [
    `2024-0${3 + Math.floor(i / 6)}-${String(3 + (i % 6) * 4).padStart(2, "0")}`,
    i % 2 ? "POS PURCHASE SHOPRITE LEKKI" : "UBER TRIP 4A",
    12000,
    0,
  ]);
  const rich = { ...PROFILE, income: "1m_2m" as const, incomeSources: ["salary" as const], primaryIncomeSource: "salary" as const };
  const poor = { ...PROFILE, income: "0_50k" as const, incomeSources: ["salary" as const], primaryIncomeSource: "salary" as const };

  // Money from three different people, nothing confirmable as earnings.
  const fromPeople: [string, string, number, number][] = [
    ...spend,
    ["2024-03-06", "NIP TRANSFER FROM AMA NWOSU", 0, 100000],
    ["2024-04-07", "NIP TRANSFER FROM TUNDE BELLO", 0, 100000],
    ["2024-05-08", "NIP TRANSFER FROM CHIDI OKAFOR", 0, 100000],
  ];
  fromPeople.sort((a, b) => a[0].localeCompare(b[0]));
  const a1 = await incomePlanFor(fromPeople, rich);
  const a2 = await incomePlanFor(fromPeople, poor);
  check("with no confirmed earnings, the plan sizes income from what arrived, not from the dropdown", a1?.income.basis === "estimated" && a1.income.monthly >= 80_000 && a1.income.monthly <= 120_000);
  check("two very different stated incomes give the same plan when the statement is the same", a1?.income.monthly === a2?.income.monthly);

  // One salary in a long statement, in the partial first month.
  const oneSalary: [string, string, number, number][] = [...spend, ["2024-03-05", "SALARY PAYMENT ACME LTD", 0, 900000]];
  oneSalary.sort((a, b) => a[0].localeCompare(b[0]));
  const b1 = await incomePlanFor(oneSalary, rich);
  check("a single confirmed salary is not erased by the months around it (no fall-back to the dropdown)", b1?.income.basis === "statement" && b1.income.monthly > 100_000 && b1.income.monthly !== 1_000_000);

  const noCredits = await incomePlanFor(spend, rich);
  check("only when nothing at all arrives does the plan fall back to what they said", noCredits?.income.basis === "stated" && noCredits.income.monthly === 1_000_000);
}

async function verifyPassThrough() {
  console.log("\n== money that only passes through (forwarded to someone else) ==");

  // 1) Money arrives, and a near-identical amount leaves the same day for a DIFFERENT person —
  //    whose remark ("school fees") would otherwise be keyword-matched as the account
  //    holder's own Education spending. The structural match should override that.
  const csv1 = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Mar-2024,"NIP TRANSFER FROM JARED OKORO",,50000,150000',
    '01-Mar-2024,"NIP TRANSFER TO CHIDI EZE | school fees",50000,,100000',
  ].join("\n");
  const ex1 = await extractStatement({ buffer: Buffer.from(csv1), filename: "pt1.csv", mimeType: "text/csv" });
  const txs1 = await categorizeTransactions(ex1.transactions, { profile: PROFILE });
  const inflow1 = txs1.find((t) => t.direction === "in");
  const outflow1 = txs1.find((t) => t.direction === "out");
  check(
    "money that arrives and leaves again for someone else is 'Transfers' on both sides, overriding the outflow's own keyword category",
    inflow1?.category === "Transfers" && inflow1.subtype === "pass_through" && outflow1?.category === "Transfers" && outflow1.subtype === "pass_through"
  );
  check("the two legs are linked to each other", inflow1?.relatedTransactionId === outflow1?.id && outflow1?.relatedTransactionId === inflow1?.id);
  const a1 = computeFinancialAnalysis(txs1, PROFILE);
  check("it counts as neither income nor spending", a1.earnedIncome === 0 && a1.outflowSplit.spent === 0);
  check("analysis.passThrough reports the total, count and number of people", a1.passThrough?.total === 50000 && a1.passThrough.count === 1 && a1.passThrough.people === 1);

  // 2) A small cut kept (fee absorbed elsewhere) still counts — the outflow can be a little
  //    less than what arrived, but the match isn't forced when it's a coincidence.
  const csv2 = [
    "Value Date,Narration,Debit,Credit,Balance",
    '05-Mar-2024,"NIP TRANSFER FROM AISHA BELLO",,40000,90000',
    '06-Mar-2024,"NIP TRANSFER TO YUSUF DANJUMA",39200,,50800',
  ].join("\n");
  const ex2 = await extractStatement({ buffer: Buffer.from(csv2), filename: "pt2.csv", mimeType: "text/csv" });
  const txs2 = await categorizeTransactions(ex2.transactions, { profile: PROFILE });
  check(
    "a slightly smaller amount, a day later, still matches as a pass-through",
    txs2.find((t) => t.direction === "in")?.subtype === "pass_through" && txs2.find((t) => t.direction === "out")?.subtype === "pass_through"
  );

  // 3) Money that just bounces back to the SAME person isn't "forwarding" — leave it alone.
  const csv3 = [
    "Value Date,Narration,Debit,Credit,Balance",
    '10-Mar-2024,"NIP TRANSFER FROM TOLU ADEYEMI",,20000,70000',
    '10-Mar-2024,"NIP TRANSFER TO TOLU ADEYEMI",20000,,50000',
  ].join("\n");
  const ex3 = await extractStatement({ buffer: Buffer.from(csv3), filename: "pt3.csv", mimeType: "text/csv" });
  const txs3 = await categorizeTransactions(ex3.transactions, { profile: PROFILE });
  check("sending money straight back to the same person is not treated as a pass-through", !txs3.some((t) => t.subtype === "pass_through"));

  // 4) More than a few days apart: no match, and the outflow keeps its own honest category.
  const csv4 = [
    "Value Date,Narration,Debit,Credit,Balance",
    '01-Apr-2024,"NIP TRANSFER FROM KEMI ADEBAYO",,60000,160000',
    '10-Apr-2024,"NIP TRANSFER TO SEUN OGUNDIPE | rent",58000,,102000',
  ].join("\n");
  const ex4 = await extractStatement({ buffer: Buffer.from(csv4), filename: "pt4.csv", mimeType: "text/csv" });
  const txs4 = await categorizeTransactions(ex4.transactions, { profile: PROFILE });
  check(
    "a payment more than a few days after the credit is not linked as a pass-through",
    !txs4.some((t) => t.subtype === "pass_through") && txs4.find((t) => t.rawDescription.includes("SEUN OGUNDIPE"))?.category === "Housing"
  );

  // 5) It's actually surfaced to the person — a highlight and a plain-language finding.
  const insights1 = generateMockInsights(PROFILE, a1);
  const finding = insights1.findings.find((f) => f.id === "pass-through");
  check("the report explains it in plain language, grounded in the real amount", !!finding && finding.title.includes("₦50,000"));
  const report1 = buildReport(a1, insights1);
  check("it shows up as a highlight on the report", report1.highlights.some((h) => h.id === "pass-through"));
}

async function verifyColumnSniffing() {
  console.log("\n== extraction: guessing columns from content when headers are unfamiliar ==");

  // A single signed-amount column, headers nothing in ALIASES would match, from a bank
  // with no registered signature — this must fall through to the generic adapter.
  const singleAmountCsv = [
    "Txn Dt,Particulars2,Amt,Bal",
    "01-Mar-2024,SALARY PAYMENT ACME LTD,200000,300000",
    "02-Mar-2024,NIP TRANSFER TO 08031234567 food,-9000,291000",
    "05-Mar-2024,NETFLIX.COM SUBSCRIPTION,-4500,286500",
    "08-Mar-2024,UBER TRIP,-3200,283300",
  ].join("\n");
  const ex1 = await extractStatement({ buffer: Buffer.from(singleAmountCsv), filename: "unknown-bank.csv", mimeType: "text/csv" });
  check("an unfamiliar single signed-amount column is still extracted (not flagged for review)", !ex1.needsReview && ex1.transactions.length === 4);
  check("amounts and directions came out right despite the odd headers", ex1.transactions.find((t) => /SALARY/.test(t.rawDescription))?.direction === "in" && ex1.transactions.find((t) => /UBER/.test(t.rawDescription))?.amount === 3200);
  check("the guess is disclosed as a warning, not presented as a confident header match", ex1.issues.some((i) => /guessed/i.test(i.message)));

  // A debit/credit split under headers like "Dr" and "Cr" (not in ALIASES).
  const splitCsv = [
    "Txn Dt,Particulars2,Dr,Cr,Bal",
    "01-Mar-2024,SALARY PAYMENT ACME LTD,,200000,300000",
    "02-Mar-2024,NIP TRANSFER TO 08031234567 food,9000,,291000",
    "05-Mar-2024,NETFLIX.COM SUBSCRIPTION,4500,,286500",
    "08-Mar-2024,UBER TRIP,3200,,283300",
    "10-Mar-2024,SALARY PAYMENT ACME LTD,,200000,483300",
  ].join("\n");
  const ex2 = await extractStatement({ buffer: Buffer.from(splitCsv), filename: "unknown-bank-2.csv", mimeType: "text/csv" });
  check("an unfamiliar debit/credit split is recognised as two sparse numeric columns, not one", !ex2.needsReview && ex2.transactions.length === 5);
  check("direction follows which of the two sparse columns was filled", ex2.transactions.filter((t) => t.direction === "in").length === 2 && ex2.transactions.filter((t) => t.direction === "out").length === 3);

  // A header match always wins over a content guess, even when the header-named column
  // would also have scored well on content.
  const headerWinsCsv = [
    "Date,Narration,Amount,Reference",
    "01-Mar-2024,SALARY PAYMENT ACME LTD,200000,1029384756",
    "02-Mar-2024,NIP TRANSFER TO 08031234567 food,-9000,1029384757",
    "05-Mar-2024,NETFLIX.COM SUBSCRIPTION,-4500,1029384758",
  ].join("\n");
  const ex3 = await extractStatement({ buffer: Buffer.from(headerWinsCsv), filename: "normal-bank.csv", mimeType: "text/csv" });
  check("a clean header match produces no sniffing warning", !ex3.needsReview && !ex3.issues.some((i) => /guessed/i.test(i.message)));

  // Genuinely unusable input (no numeric column at all) is still honestly flagged, not forced.
  const unusableCsv = ["Name,Note", "John,hello", "Jane,hi there friend"].join("\n");
  const ex4 = await extractStatement({ buffer: Buffer.from(unusableCsv), filename: "not-a-statement.csv", mimeType: "text/csv" });
  check("content sniffing doesn't fabricate a statement out of non-statement data", ex4.needsReview);
}

async function main() {
  await verifyCsvFixture();
  await verifyColumnSniffing();
  await verifyPassThrough();
  await verifyBankChargeSanity();
  await verifyIncomeFollowsStatement();
  await verifySessionStore();
  await verifyMateriality();
  await verifyBehavior();
  await verifyIncomeRhythm();
  await verifyMoneyPlan();
  await verifyIncomeCheck();
  await verifyBettingProfit();
  await verifyQuestionSelection();
  await verifyFullNarrationOnQuestions();
  await verifyTransportGroceriesAndFronting();
  await verifyNigerianFixture();
  await verifyPdfFixture();
  await verifyEncryptedPdfFixture();
  await verifyAccountSectionSplitting();
  await verifyCategorizationImprovements();
  await verifyWrappedNarrationsAndBanks();
  await verifyBalanceCheck();
  await verifyRealStatementLessons();
  verifyRememberedAnswers();
  await verifyDiscountsAndAdmin();

  console.log(`\n${failures === 0 ? "All checks passed." : `${failures} check(s) failed.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

async function verifyDiscountsAndAdmin() {
  console.log("\n== discount codes, unlocks and admin ==");
  // Prices: ₦2,000 full.
  check("50% off ₦2,000 is ₦1,000", discountedPriceKobo({ kind: "percent", value: 50 }) === 100_000);
  check("33% off rounds down to whole naira (₦1,340)", discountedPriceKobo({ kind: "percent", value: 33 }) === 134_000);
  check("₦500 off is ₦1,500", discountedPriceKobo({ kind: "fixed", value: 500 }) === 150_000);
  check("a fixed discount never goes below zero", discountedPriceKobo({ kind: "fixed", value: 5000 }) === 0);
  check("100% off and free codes cost nothing", discountedPriceKobo({ kind: "percent", value: 100 }) === 0 && discountedPriceKobo({ kind: "free", value: 0 }) === 0);
  check("generated codes are 8 readable characters", /^[A-HJ-NP-Z2-9]{8}$/.test(generateCode()));

  // Creating and checking codes (in memory: no Redis configured in tests).
  const half = await createDiscount({ code: "half50", kind: "percent", value: 50, maxUses: null, expiresAt: null, note: "" });
  check("codes are stored uppercase", half.ok && half.discount.code === "HALF50");
  const dup = await createDiscount({ code: "HALF50", kind: "percent", value: 10, maxUses: null, expiresAt: null, note: "" });
  check("a code can't be created twice", !dup.ok);
  const bad = await createDiscount({ code: "X", kind: "percent", value: 150, maxUses: null, expiresAt: null, note: "" });
  check("invalid codes are refused", !bad.ok);
  const checked = await checkDiscount(" half50 ");
  check("codes match regardless of case and spaces", checked.ok && checked.priceKobo === 100_000);
  check("an unknown code is refused", !(await checkDiscount("NOPE123")).ok);
  await setDiscountActive("HALF50", false);
  check("a code that's turned off is refused", !(await checkDiscount("HALF50")).ok);
  await setDiscountActive("HALF50", true);

  const once = await createDiscount({ code: "FREEONE", kind: "free", value: 0, maxUses: 1, expiresAt: null, note: "giveaway" });
  check("a free code is created", once.ok);
  const freeCode = once.ok ? once.discount : null!;
  check("the first person gets the only use of a one-use free code", await claimFreeUse(freeCode));
  check("a second person can't", !(await claimFreeUse(freeCode)));
  check("the failed claim doesn't count as a use", (await getUses("FREEONE")) === 1);
  check("a used-up code says so", !(await checkDiscount("FREEONE")).ok);

  // Unlocking through the shared helper.
  check("references map back to the report id", reportIdFromReference("abc-123_lq2x9") === "abc-123" && reportIdFromReference("abc-123") === "abc-123");
  const before = sumStats(await readDailyStats(1));
  const report = { id: "rep-discount-1", status: "free" } as unknown as Parameters<typeof createSession>[0];
  await createSession(report, {} as UserProfile, [], {} as Parameters<typeof createSession>[3]);
  await updateSessionPayment("rep-discount-1", (r) => {
    r.discount = { code: "HALF50", amountKobo: 100_000 };
    r.checkouts = { "rep-discount-1_a": { amountKobo: 100_000, code: "HALF50" } };
  });
  const session = (await getSession("rep-discount-1"))!;
  check("a checkout's expected price is remembered", expectedCharge(session, "rep-discount-1_a").amountKobo === 100_000);
  check("an unknown reference is full price", expectedCharge(session, "rep-discount-1").amountKobo === 200_000);
  check("paying less than asked doesn't unlock", (await unlockAfterPayment(session, "rep-discount-1", "rep-discount-1_a", 50_000)) === undefined);
  const unlocked = await unlockAfterPayment(session, "rep-discount-1", "rep-discount-1_a", 100_000);
  check("paying the discounted price unlocks", unlocked?.status === "unlocked");
  // The webhook and verify both confirming the same payment must count it once.
  await unlockReport("rep-discount-1", { kind: "paid", amountKobo: 100_000, code: "HALF50" });
  const after = sumStats(await readDailyStats(1));
  check("a paid unlock is counted once", after.paidUnlocks - before.paidUnlocks === 1);
  check("its revenue is the discounted price", after.revenueKobo - before.revenueKobo === 100_000);
  check("the discount given away is counted", after.discountKobo - before.discountKobo === 100_000);
  check("the code's use is counted once", (await getUses("HALF50")) === 1);

  await createSession({ id: "rep-free-1", status: "free" } as unknown as Parameters<typeof createSession>[0], {} as UserProfile, [], {} as Parameters<typeof createSession>[3]);
  await unlockReport("rep-free-1", { kind: "free", code: "FREEONE" });
  const afterFree = sumStats(await readDailyStats(1));
  check("a free-code unlock is counted as free, with no revenue", afterFree.freeUnlocks - after.freeUnlocks === 1 && afterFree.revenueKobo === after.revenueKobo);
  check("latest unlocks list the free one first", (await readRecentUnlocks(1))[0]?.kind === "free");

  const listed = await listDiscounts();
  check("the admin list shows codes with their uses", listed.some((d) => d.code === "FREEONE" && d.uses === 1));
  await deleteDiscount("FREEONE");
  check("a deleted code is gone", !(await listDiscounts()).some((d) => d.code === "FREEONE"));

  // Admin sign-in.
  const savedPassword = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  check("with no ADMIN_PASSWORD nobody can sign in", !passwordMatches("") && createAdminToken() === null);
  process.env.ADMIN_PASSWORD = "correct horse battery";
  check("the right password matches", passwordMatches("correct horse battery") && !passwordMatches("wrong"));
  const token = createAdminToken()!;
  check("a fresh admin token is valid", tokenIsValid(token));
  check("a tampered token is refused", !tokenIsValid(token.slice(0, -1) + (token.endsWith("0") ? "1" : "0")));
  check("an expired token is refused", !tokenIsValid(token, Date.now() + 8 * 24 * 60 * 60 * 1000));
  process.env.ADMIN_PASSWORD = "a different password";
  check("changing the password signs everyone out", !tokenIsValid(token));
  if (savedPassword === undefined) delete process.env.ADMIN_PASSWORD;
  else process.env.ADMIN_PASSWORD = savedPassword;
}

main();
