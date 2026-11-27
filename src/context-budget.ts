/**
 * How much of the conversation a full replay may carry.
 *
 * The renderer used two constants. A budget plan makes the basis explicit so a
 * ledger row can say which one produced it, and so E1/E2 can swap a measured
 * basis in without changing the renderer's behavior by accident.
 *
 * `legacy` is the pair the adapter has always used: 120k characters total and
 * an 8k cap per tool call or result. It is a character proxy, not a token
 * count, and it does not include images yet.
 */
export interface BudgetPlan {
  readonly basis: "legacy" | "plan";
  /** Whole-transcript cap, in characters. */
  readonly maxTotalChars: number;
  /** Per tool-call input or tool-result output cap, in characters. */
  readonly maxToolResultChars: number;
}

export function legacyBudgetPlan(): BudgetPlan {
  return { basis: "legacy", maxTotalChars: 120_000, maxToolResultChars: 8_000 };
}
