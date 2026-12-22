import type { ExtractionResult } from "@/lib/types";
import { extractFromCsv } from "./csv";
import { extractFromPdf } from "./pdf";
import { validateExtraction } from "./validate";
import { reconcileWithBalance } from "./balanceCheck";

export interface StatementFile {
  buffer: Buffer;
  filename: string;
  mimeType: string;
}

/**
 * Single entry point for turning an uploaded statement into normalized, validated
 * transactions. Everything downstream (categorization, analysis, LLM, report) only
 * ever depends on this function's output — the extraction internals can change freely.
 */
export async function extractStatement(file: StatementFile): Promise<ExtractionResult> {
  const isCsv = file.mimeType.includes("csv") || file.filename.toLowerCase().endsWith(".csv");
  const isPdf = file.mimeType.includes("pdf") || file.filename.toLowerCase().endsWith(".pdf");

  let result: ExtractionResult;

  if (isCsv) {
    result = extractFromCsv(file.buffer.toString("utf-8"));
  } else if (isPdf) {
    result = await extractFromPdf(file.buffer);
  } else {
    result = {
      transactions: [],
      sourceFormat: "csv",
      adapterUsed: "none",
      issues: [{ level: "error", message: "Unsupported file type. Please upload a PDF or CSV bank statement." }],
      needsReview: true,
    };
  }

  // The running balance settles money-in vs money-out whatever the column layout.
  const checked = reconcileWithBalance(result.transactions);
  if (checked.corrected > 0) {
    result = {
      ...result,
      transactions: checked.transactions,
      issues: [
        ...result.issues,
        {
          level: "info",
          message: checked.columnsSwapped
            ? "This statement lists money in and money out the other way round from most. We used the running balance to read every transaction the right way."
            : `${checked.corrected} transaction(s) were corrected to match the running balance (money in vs money out).`,
        },
      ],
    };
  }

  return validateExtraction(result);
}

export * from "./types";
