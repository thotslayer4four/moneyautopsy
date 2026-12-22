import { randomUUID } from "crypto";
import type { ExtractionResult, NormalizedTransaction } from "@/lib/types";
import { counterpartyFields } from "./counterparty";
import { cleanDescription, guessMerchant, isCashWithdrawalDescription, parseAmount, parseFlexibleDate, parseTimeOfDay } from "./normalize";

const DATE_SRC = "(\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}[-/][A-Za-z]{3,9}[-/]\\d{2,4}|\\d{1,2}[\\s-][A-Za-z]{3,9}[\\s-]\\d{2,4}|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4})";
const DATE_START = new RegExp(`^${DATE_SRC}`);
const TIME_START = /^\s*\d{1,2}:\d{2}:\d{2}/;

// Deliberately does NOT allow a bare "N"/"$" currency prefix here — those single letters
// collide with ordinary words ending in 'n' (e.g. "chicken 3,000.00"), which would eat
// part of the preceding word as if it were part of the number.
const NUMBER_SRC = "-?\\(?₦?\\s?[\\d][\\d,]*\\.\\d{2}\\)?(?:\\s?(?:DR|CR))?";

// A "cell" in a debit/credit/balance table is either a real amount or an explicit blank
// marker ("--") that some statements (OPay's in particular) print instead of just leaving
// the column empty. Capturing both lets us read direction straight off column position
// instead of guessing it from a running-balance delta — which, once wrong, throws off
// every transaction after it.
const CELL_TOKEN = new RegExp(`(${NUMBER_SRC})|(--+)`, "gi");

/** One piece of text on a PDF page, with where it starts and how wide it is. */
export interface PdfTextItem {
  str: string;
  x: number;
  width: number;
}

/** A line of a PDF page: its text, its height on the page, and the pieces it was built from. */
export interface PdfLine {
  text: string;
  y: number;
  page: number;
  items: PdfTextItem[];
}

/** Groups pdf.js text items into lines using their vertical position, left to right. */
function groupIntoLines(items: { str: string; transform: number[]; width?: number }[], page: number): PdfLine[] {
  const byY = new Map<number, PdfTextItem[]>();
  for (const item of items) {
    if (!item.str.trim()) continue;
    const y = Math.round(item.transform[5]);
    // Merge items within 2px of an existing line bucket (handles sub-pixel jitter).
    let bucket = y;
    for (const existingY of byY.keys()) {
      if (Math.abs(existingY - y) <= 2) {
        bucket = existingY;
        break;
      }
    }
    if (!byY.has(bucket)) byY.set(bucket, []);
    byY.get(bucket)!.push({ str: item.str, x: item.transform[4], width: item.width ?? 0 });
  }
  return Array.from(byY.entries())
    .sort((a, b) => b[0] - a[0]) // top of page first (higher y = higher on page)
    .map(([y, parts]) => {
      const sorted = [...parts].sort((a, b) => a.x - b.x);
      return { y, page, items: sorted, text: sorted.map((p) => p.str).join(" ") };
    });
}

/** Extracts every line of a text-based PDF, with positions. */
export async function extractPdfRows(buffer: Buffer): Promise<PdfLine[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    disableFontFace: true,
  }).promise;

  const lines: PdfLine[] = [];
  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    lines.push(
      ...groupIntoLines(
        content.items.filter((i): i is typeof i & { str: string } => "str" in i) as { str: string; transform: number[]; width?: number }[],
        pageNum
      )
    );
  }
  return lines;
}

/** Extracts raw text lines from every page of a text-based PDF. */
export async function extractPdfLines(buffer: Buffer): Promise<string[]> {
  return (await extractPdfRows(buffer)).map((l) => l.text);
}

interface Cell {
  isDash: boolean;
  value: number | null;
}

interface AnchorLine {
  lineIndex: number;
  date: string;
  time: string | null;
  ownDescription: string;
  cells: Cell[];
  rawLine: string;
}

/** Strips a leading date, and — common on statements with both a timestamp and a
 * separate "value date" column — an optional following time and a second date. */
function stripLeadingDateTimeDate(line: string): { date: string; time: string | null; rest: string } | null {
  const dateMatch = line.match(DATE_START);
  if (!dateMatch) return null;
  const date = parseFlexibleDate(dateMatch[1]);
  if (!date) return null;

  let rest = line.slice(dateMatch[0].length);

  let time: string | null = null;
  const timeMatch = rest.match(TIME_START);
  if (timeMatch) {
    time = parseTimeOfDay(timeMatch[0]);
    rest = rest.slice(timeMatch[0].length);
  }

  const secondDateMatch = rest.match(new RegExp(`^\\s*${DATE_SRC}`));
  if (secondDateMatch) rest = rest.slice(secondDateMatch[0].length);

  return { date, time, rest };
}

/** A line is a transaction "anchor" if it starts with a date and contains at least one
 * amount/blank cell after that. Everything else is treated as a text fragment — usually
 * a wrapped continuation of a neighboring anchor's narration. */
function classifyAnchor(line: string, lineIndex: number): AnchorLine | null {
  const stripped = stripLeadingDateTimeDate(line);
  if (!stripped) return null;
  const { date, time, rest } = stripped;

  const cellMatches = Array.from(rest.matchAll(CELL_TOKEN));
  if (cellMatches.length === 0) return null;

  const firstCellIndex = cellMatches[0].index ?? rest.length;
  const ownDescription = cleanDescription(rest.slice(0, firstCellIndex));

  const cells: Cell[] = cellMatches.map((m) => {
    const isDash = m[2] !== undefined;
    return { isDash, value: isDash ? null : parseAmount(m[1]) };
  });

  return { lineIndex, date, time, ownDescription, cells, rawLine: line };
}

interface Resolved {
  amount: number;
  type: "income" | "expense";
  balance: number | null;
}

/** Reads direction and amount straight off column position for a 3-cell
 * [debit, credit, balance] row, using the explicit blank marker rather than a guess. */
function resolveFromCells(cells: Cell[]): Resolved | null {
  if (cells.length < 3) return null;
  const [debit, credit, bal] = cells.slice(-3);
  const balance = bal.isDash ? null : bal.value;
  const debitReal = !debit.isDash && !!debit.value && Math.abs(debit.value) > 0;
  const creditReal = !credit.isDash && !!credit.value && Math.abs(credit.value) > 0;

  if (debitReal && !creditReal) return { amount: Math.abs(debit.value!), type: "expense", balance };
  if (creditReal && !debitReal) return { amount: Math.abs(credit.value!), type: "income", balance };
  if (debitReal && creditReal) {
    // Both populated is unusual — treat the larger figure as the real movement.
    return Math.abs(debit.value!) >= Math.abs(credit.value!)
      ? { amount: Math.abs(debit.value!), type: "expense", balance }
      : { amount: Math.abs(credit.value!), type: "income", balance };
  }
  return null;
}

/** Fallback for simpler two-column [amount, balance] statements (no explicit debit/credit
 * split) — infers direction from how the running balance moved. */
function resolveFromDelta(cells: Cell[], previousBalance: number | null, description: string): Resolved | null {
  if (cells.length !== 2) return null;
  const [amt, bal] = cells;
  if (amt.isDash || amt.value === null || amt.value === 0) return null;
  const balance = bal.isDash ? null : bal.value;

  if (previousBalance !== null && balance !== null) {
    return {
      amount: Math.abs(balance - previousBalance) || Math.abs(amt.value),
      type: balance >= previousBalance ? "income" : "expense",
      balance,
    };
  }
  return {
    amount: Math.abs(amt.value),
    type: /credit|deposit|salary|inflow/i.test(description) ? "income" : "expense",
    balance,
  };
}

type Segment =
  | { kind: "anchor"; anchor: AnchorLine; position: PdfLine | null }
  | { kind: "fragment"; text: string; position: PdfLine | null };

// A text item that is only a date and/or time (the Trans. Time / Value Date columns).
const DATE_ITEM = /^\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-\s/][A-Za-z]{3,9}[-\s/]\d{2,4}|\d{1,2}\/\d{1,2}\/\d{2,4})?\s*(?:\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?\s*$/i;
// A text item that is only an amount or a blank marker (the Debit / Credit / Balance columns).
const CELL_ITEM = new RegExp(`^\\s*(?:${NUMBER_SRC}|--+)\\s*$`, "i");
// The table's column-title row.
const TABLE_HEADER = (text: string) =>
  /\b(description|narration|details|remarks?|particulars)\b/i.test(text) &&
  /\b(debit|credit|balance|amount|money in|money out|withdrawals?|deposits?)\b/i.test(text);

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

/**
 * Places every wrapped line of the Description column with the transaction it belongs to,
 * using where it sits on the page rather than guessing from line order.
 *
 *  - Columns: the Description column lies between the date columns and the first amount column,
 *    measured off the transaction lines themselves. Only text inside it counts, so a wrapped
 *    reference number or channel never leaks into a narration.
 *  - Rows: a statement draws a little more space between rows than between the wrapped lines of
 *    one row. So between two transactions, the wrapped lines split at the widest gap: those
 *    above it finish the upper transaction, those below start the lower one. This works whether
 *    a statement prints the date on a row's first line or (like OPay) on its middle line.
 *
 * Returns null when lines carry no positions (plain text input), so the caller falls back.
 */
function attachByPosition(segments: Segment[]): Map<number, { head: string[]; tail: string[] }> | null {
  if (segments.length === 0 || segments.some((s) => !s.position)) return null;
  const anchors = segments.filter((s): s is Extract<Segment, { kind: "anchor" }> => s.kind === "anchor");
  if (anchors.length === 0) return null;

  // Column bounds of the Description column.
  const dateEnds: number[] = [];
  const cellStarts: number[] = [];
  for (const a of anchors) {
    let inDates = true;
    let dateEnd: number | null = null;
    let descriptionStart: number | null = null;
    for (const item of a.position!.items) {
      if (CELL_ITEM.test(item.str)) {
        cellStarts.push(item.x);
        break;
      }
      if (inDates && DATE_ITEM.test(item.str)) dateEnd = item.x + item.width;
      else {
        inDates = false;
        descriptionStart ??= item.x;
      }
    }
    // Where this row's own description begins is a hard limit: the date columns can't end past
    // it, however wide their text measures (widths are estimates; positions are exact).
    if (dateEnd !== null) dateEnds.push(descriptionStart !== null ? Math.min(dateEnd, descriptionStart) : dateEnd);
  }
  const left = dateEnds.length ? median(dateEnds) : -Infinity;
  const right = cellStarts.length ? Math.min(...cellStarts.filter((x) => x > left)) : Infinity;
  const descriptionText = (line: PdfLine) =>
    cleanDescription(line.items.filter((i) => i.x >= left - 1 && i.x < right - 1).map((i) => i.str).join(" "));

  const parts = new Map<number, { head: string[]; tail: string[] }>();
  for (const a of anchors) parts.set(a.anchor.lineIndex, { head: [], tail: [] });

  type Entry = { kind: "anchor"; y: number; id: number } | { kind: "line"; y: number; text: string } | { kind: "header"; y: number };
  const allY = segments.map((s) => s.position!);
  const pages = [...new Set(allY.map((p) => p.page))];

  // Each page as a top-to-bottom list of transactions and wrapped description lines.
  const pageEntries = pages.map((page) => {
    const onPage = segments.filter((s) => s.position!.page === page);
    const anchorYs = onPage.filter((s) => s.kind === "anchor").map((s) => s.position!.y);
    const topAnchor = anchorYs.length ? Math.max(...anchorYs) : -Infinity;
    // Column-title rows. Only one above every transaction on the page marks where the table
    // starts (everything above it is page title and account details). Others — a second
    // account's table further down the same page — are skipped, never treated as a page top.
    const headers = onPage.filter((s) => s.kind === "fragment" && TABLE_HEADER(s.position!.text));
    const pageTop = headers.map((h) => h.position!.y).filter((y) => y > topAnchor);
    const headerY = pageTop.length ? Math.min(...pageTop) : Infinity;

    const entries: Entry[] = [];
    if (headerY !== Infinity) entries.push({ kind: "header", y: headerY });
    for (const s of onPage) {
      const y = s.position!.y;
      if (y >= headerY || headers.includes(s)) continue;
      if (s.kind === "anchor") entries.push({ kind: "anchor", y, id: s.anchor.lineIndex });
      else {
        const text = descriptionText(s.position!);
        if (text) entries.push({ kind: "line", y, text });
      }
    }
    return entries.sort((a, b) => b.y - a.y);
  });

  // How far a wrapped line can sit from its row. Between two transactions, the widest gap is
  // the row boundary and the others are spacing inside a row; the reach is halfway between the
  // two, so at a page's open ends a line is kept with a row only if it's closer than a boundary.
  const inside: number[] = [];
  const between: number[] = [];
  for (const entries of pageEntries) {
    let last: Entry | null = null;
    let run: number[] = [];
    for (const e of entries) {
      if (e.kind === "line") {
        if (last) run.push(e.y);
        continue;
      }
      if (last?.kind === "anchor" && e.kind === "anchor" && run.length > 0) {
        const seq = [last.y, ...run, e.y];
        const g = seq.slice(1).map((y, k) => seq[k] - y);
        const widest = Math.max(...g);
        between.push(widest);
        g.splice(g.indexOf(widest), 1);
        inside.push(...g);
      }
      last = e;
      run = [];
    }
  }
  const lineGaps: number[] = [];
  for (let i = 1; i < allY.length; i++) if (allY[i].page === allY[i - 1].page && allY[i - 1].y > allY[i].y) lineGaps.push(allY[i - 1].y - allY[i].y);
  // Row boundaries are measured at the lower quartile: a sparse page (two rows with blank space
  // between) makes a few boundaries huge, and they mustn't stretch the reach.
  const lowerQuartile = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 4)];
  const reach =
    inside.length && between.length ? (median(inside) + lowerQuartile(between)) / 2 : (median(lineGaps) || 12) * 1.3;

  // The last transaction of the previous page, which a row broken across the page break
  // continues onto the top of the next one.
  let previousPageLast: { head: string[]; tail: string[] } | null = null;
  // And the start of a row that a page break cut off at the bottom, for the next page's first row.
  let carriedHead: string[] = [];

  for (const entries of pageEntries) {
    const firstHere = entries.find((e): e is Extract<Entry, { kind: "anchor" }> => e.kind === "anchor");
    if (firstHere && carriedHead.length) parts.get(firstHere.id)!.head.push(...carriedHead);
    if (firstHere) carriedHead = [];
    let i = 0;
    while (i < entries.length) {
      if (entries[i].kind !== "line") {
        i++;
        continue;
      }
      const start = i;
      while (i < entries.length && entries[i].kind === "line") i++;
      const run = entries.slice(start, i) as Extract<Entry, { kind: "line" }>[];
      const above = start > 0 ? entries[start - 1] : null;
      const below = i < entries.length ? entries[i] : null;
      const upper = above?.kind === "anchor" ? parts.get(above.id)! : null;
      const lower = below?.kind === "anchor" ? parts.get(below.id)! : null;

      if (upper && lower) {
        // Split at the widest gap; if every gap is the same, by whichever line is nearer.
        const seq = [above!.y, ...run.map((r) => r.y), below!.y];
        const g = seq.slice(1).map((y, k) => seq[k] - y);
        const widest = Math.max(...g);
        if (widest - Math.min(...g) < 0.5) {
          for (const r of run) (above!.y - r.y <= r.y - below!.y ? upper.tail : lower.head).push(r.text);
        } else {
          const cut = g.indexOf(widest);
          upper.tail.push(...run.slice(0, cut).map((r) => r.text));
          lower.head.push(...run.slice(cut).map((r) => r.text));
        }
      } else if (lower) {
        if (above?.kind === "header") {
          const seq = [above.y, ...run.map((r) => r.y), below!.y];
          const g = seq.slice(1).map((y, k) => seq[k] - y);
          lower.head.push(...run.slice(g.indexOf(Math.max(...g))).map((r) => r.text));
        } else {
          // Top of a page with no column titles: lines close enough start the first row here;
          // anything further up is the end of the previous page's last row, broken by the page.
          let k = run.length - 1;
          let y = below!.y;
          while (k >= 0 && run[k].y - y <= reach) {
            y = run[k].y;
            k--;
          }
          lower.head.push(...run.slice(k + 1).map((r) => r.text));
          if (previousPageLast) previousPageLast.tail.push(...run.slice(0, k + 1).map((r) => r.text));
        }
      } else if (upper) {
        // Bottom of a page: lines close enough finish the last row here; anything further
        // down starts the next page's first row, cut off by the page break.
        let k = 0;
        let y = above!.y;
        while (k < run.length && y - run[k].y <= reach) {
          y = run[k].y;
          k++;
        }
        upper.tail.push(...run.slice(0, k).map((r) => r.text));
        carriedHead.push(...run.slice(k).map((r) => r.text));
      }
    }
    const anchorsHere = entries.filter((e): e is Extract<Entry, { kind: "anchor" }> => e.kind === "anchor");
    if (anchorsHere.length) previousPageLast = parts.get(anchorsHere[anchorsHere.length - 1].id)!;
  }
  return parts;
}

export function parseStatementLines(lines: (string | PdfLine)[]): { transactions: NormalizedTransaction[]; skipped: number } {
  const debug = !!process.env.DEBUG_PDF_EXTRACTION;

  // Pass 1: classify every line as a transaction anchor or a plain-text fragment.
  const segments: Segment[] = lines.map((input) => {
    const line = typeof input === "string" ? input : input.text;
    const position = typeof input === "string" ? null : input;
    const anchor = classifyAnchor(line, 0);
    return anchor
      ? { kind: "anchor" as const, anchor, position }
      : { kind: "fragment" as const, text: cleanDescription(line), position };
  });
  // Re-assign line indices now that we know the real order (classifyAnchor above was
  // called with a placeholder index).
  let idx = 0;
  for (const s of segments) if (s.kind === "anchor") s.anchor.lineIndex = idx++;

  // Pass 2: attach fragment runs to whichever neighboring anchor is missing a
  // description, splitting a run between both neighbors when they both need one.
  // This recovers narrations that wrap onto their own line(s) around a transaction's
  // numeric row rather than sitting inline with it.
  //
  // When we know where each line sits on the page (a real PDF), wrapped lines are placed by
  // position instead — see attachByPosition. This guessing is only the fallback.
  const descriptionParts =
    attachByPosition(segments) ?? new Map<number, { head: string[]; tail: string[] }>();
  const positioned = descriptionParts.size > 0;
  if (!positioned) for (const s of segments) if (s.kind === "anchor") descriptionParts.set(s.anchor.lineIndex, { head: [], tail: [] });

  let prevAnchor: AnchorLine | null = null;
  for (let i = 0; !positioned && i < segments.length; ) {
    const seg = segments[i];
    if (seg.kind === "anchor") {
      prevAnchor = seg.anchor;
      i++;
      continue;
    }

    const run: string[] = [];
    while (i < segments.length && segments[i].kind === "fragment") {
      const text = (segments[i] as Extract<Segment, { kind: "fragment" }>).text;
      if (text) run.push(text);
      i++;
    }
    const nextAnchor = i < segments.length ? (segments[i] as Extract<Segment, { kind: "anchor" }>).anchor : null;
    if (run.length === 0) continue;

    const prevNeedsIt = !!prevAnchor && !prevAnchor.ownDescription;
    const nextNeedsIt = !!nextAnchor && !nextAnchor.ownDescription;

    if (prevNeedsIt && nextNeedsIt) {
      const splitPoint = Math.ceil(run.length / 2);
      descriptionParts.get(prevAnchor!.lineIndex)!.tail.push(...run.slice(0, splitPoint));
      descriptionParts.get(nextAnchor!.lineIndex)!.head.push(...run.slice(splitPoint));
    } else if (prevNeedsIt) {
      descriptionParts.get(prevAnchor!.lineIndex)!.tail.push(...run);
    } else if (nextNeedsIt) {
      descriptionParts.get(nextAnchor!.lineIndex)!.head.push(...run);
    }
    // Otherwise this run has no needy neighbor — it's dropped as unattributable noise.
  }

  // Pass 3: resolve each anchor's amount/direction/balance and build the transaction.
  const transactions: NormalizedTransaction[] = [];
  let previousBalance: number | null = null;
  let skipped = 0;
  let debugCount = 0;

  for (const s of segments) {
    if (s.kind !== "anchor") continue;
    const a = s.anchor;
    const parts = descriptionParts.get(a.lineIndex)!;
    const fullDescription =
      cleanDescription([...parts.head, a.ownDescription, ...parts.tail].filter(Boolean).join(" ")) || "(no description)";

    const resolved: Resolved | null = resolveFromCells(a.cells) ?? resolveFromDelta(a.cells, previousBalance, fullDescription);

    if (!resolved || resolved.amount === 0) {
      skipped++;
      if (debug) console.log(`[skipped] line="${a.rawLine}" cells=${JSON.stringify(a.cells)}`);
      continue;
    }
    if (resolved.balance !== null) previousBalance = resolved.balance;

    let type: NormalizedTransaction["type"] = resolved.type;
    if (/transfer|trf|nip/i.test(fullDescription) && type === "expense") type = "transfer";
    if (isCashWithdrawalDescription(fullDescription) && type === "expense") type = "withdrawal";

    const rawDescription = [...parts.head, a.rawLine, ...parts.tail].join(" | ");
    const direction = resolved.type === "income" ? "in" : "out";
    const tx: NormalizedTransaction = {
      id: randomUUID(),
      date: a.date,
      time: a.time,
      direction,
      description: fullDescription,
      rawDescription,
      amount: resolved.amount,
      type,
      balance: resolved.balance,
      ...counterpartyFields(fullDescription, rawDescription, direction, guessMerchant(fullDescription)),
      paymentMethod: null,
      paymentProcessor: null,
      category: "Uncertain",
      categoryConfidence: 0,
      categoryReason: "not yet categorized",
    };
    transactions.push(tx);

    if (debug) {
      debugCount++;
      console.log(`[parsed ${debugCount}] date=${tx.date} amount=${tx.amount} type=${tx.type} balance=${tx.balance} desc="${tx.description}"`);
    }
  }

  return { transactions, skipped };
}

// Some statements (OPay's in particular) concatenate multiple account sections into one
// PDF — e.g. a main "Wallet Account" followed by a "Savings Account"/OWealth pocket, each
// with its own "Debit Count / Total Debit / Opening Balance" summary table. The second
// account's entries are usually just the other side of the same internal transfers the
// first account already recorded (money moving into/out of the pocket), so including both
// double-counts every one of those movements. We keep only the first account section.
// The summary row that opens each account section — its titles in any order ("Debit Count …
// Total Debit … Opening Balance" or "Opening Balance … Total Debit … Debit Count").
const ACCOUNT_SECTION_HEADER = { test: (line: string) => /debit count/i.test(line) && /total debit/i.test(line) && /opening balance/i.test(line) };
// A genuine second account section has a full table of its own transactions before it. A
// repeat of the SAME account's header — reprinted at the top of the next page, which some
// multi-page statements do — sits right on top of the first with little or nothing between.
// Below this count, treat it as a reprinted header, not a new section, and look further on
// rather than truncating almost the entire statement down to its first page.
const MIN_ANCHORS_PER_SECTION = 5;

export function isolatePrimaryAccountSection<T extends string | PdfLine>(lines: T[]): { lines: T[]; truncated: boolean } {
  const textOf = (l: T) => (typeof l === "string" ? l : l.text);
  const sectionStarts = lines.reduce<number[]>((acc, line, i) => {
    if (ACCOUNT_SECTION_HEADER.test(textOf(line))) acc.push(i);
    return acc;
  }, []);
  if (sectionStarts.length < 2) return { lines, truncated: false };

  for (let i = 1; i < sectionStarts.length; i++) {
    const between = lines.slice(sectionStarts[i - 1], sectionStarts[i]);
    const anchorCount = between.filter((l) => DATE_START.test(textOf(l))).length;
    if (anchorCount >= MIN_ANCHORS_PER_SECTION) {
      return { lines: lines.slice(0, sectionStarts[i]), truncated: true };
    }
  }
  return { lines, truncated: false };
}

// Looks for a header line naming the "Account Name" column, then reads the name off the
// line right after it (statements typically print "<account number> <ACCOUNT HOLDER NAME>"
// there). Knowing this lets categorization recognize transfers to/from the person's own
// name — self-transfers between their own accounts — instead of leaving them Uncertain.
const ACCOUNT_NAME_HEADER = /account\s*name/i;

const plausibleName = (text: string) =>
  /^[A-Za-z][A-Za-z .'-]{3,60}$/.test(text) && text.split(/\s+/).length >= 2 ? text : null;

export function extractAccountHolderName(lines: (string | PdfLine)[]): string | null {
  const headerIndex = lines.findIndex((l) => ACCOUNT_NAME_HEADER.test(typeof l === "string" ? l : l.text));
  if (headerIndex === -1 || headerIndex + 1 >= lines.length) return null;
  const header = lines[headerIndex];
  const next = lines[headerIndex + 1];

  // With positions: the text sitting under the "Account Name" heading, whatever else shares
  // the line (account number, address).
  if (typeof header !== "string" && typeof next !== "string") {
    const heading = header.items.find((i) => ACCOUNT_NAME_HEADER.test(i.str));
    if (heading) {
      const under = next.items.filter((i) => Math.abs(i.x - heading.x) <= 3).map((i) => i.str.trim());
      const name = under.length ? plausibleName(under.join(" ")) : null;
      if (name) return name;
    }
  }

  const candidate = typeof next === "string" ? next : next.text;
  // Strip a leading account/phone number, then keep the name up to whatever follows it
  // (an account number, an address).
  const nameOnly = candidate.replace(/^\d{6,}\s+/, "").split(/\s+\d/)[0].trim();
  return plausibleName(nameOnly);
}

export async function extractFromPdf(buffer: Buffer): Promise<ExtractionResult> {
  const issues: ExtractionResult["issues"] = [];
  let rows: PdfLine[] = [];

  try {
    rows = await extractPdfRows(buffer);
  } catch (err) {
    console.error("PDF text extraction failed:", err);
    const name = err instanceof Error ? err.name : "";
    const message =
      name === "PasswordException"
        ? "This PDF is password-protected. Remove the password (most PDF/bank apps let you export or print-to-PDF an unlocked copy) and upload it again, or upload a CSV instead."
        : name === "InvalidPDFException"
          ? "This file doesn't look like a valid PDF. Please check the file and try again."
          : "Could not read this PDF. It may be a scanned image rather than a text-based statement.";
    return {
      transactions: [],
      sourceFormat: "pdf",
      adapterUsed: "pdf-text-generic",
      issues: [{ level: "error", message }],
      needsReview: true,
    };
  }

  const lines = rows.map((r) => r.text);
  if (process.env.DEBUG_PDF_EXTRACTION) {
    console.log(`\n--- DEBUG_PDF_EXTRACTION: ${lines.length} raw line(s) grouped from PDF ---`);
    lines.slice(0, 60).forEach((line, i) => console.log(`[${i}] ${line}`));
    console.log("--- end raw lines ---\n");
  }

  if (lines.length === 0) {
    return {
      transactions: [],
      sourceFormat: "pdf",
      adapterUsed: "pdf-text-generic",
      issues: [{
        level: "error",
        message: "No extractable text found in this PDF — it may be a scanned image.",
      }],
      needsReview: true,
    };
  }

  const { lines: primaryLines, truncated } = isolatePrimaryAccountSection(rows);
  if (truncated) {
    issues.push({
      level: "info",
      message: "This statement includes more than one account section (e.g. a main wallet and a separate savings pocket). Only the first account was analyzed, since the others are usually just the other side of the same internal transfers and would double-count them.",
    });
  }

  const accountHolderName = extractAccountHolderName(rows);

  const { transactions, skipped } = parseStatementLines(primaryLines);

  if (skipped > 0) {
    issues.push({ level: "warning", message: `${skipped} line(s) looked like transactions but could not be parsed.` });
  }
  if (transactions.length === 0) {
    issues.push({ level: "error", message: "No transactions could be extracted from this PDF." });
  }

  return {
    transactions,
    sourceFormat: "pdf",
    adapterUsed: "pdf-text-generic",
    issues,
    needsReview: transactions.length === 0,
    accountHolderName,
  };
}
