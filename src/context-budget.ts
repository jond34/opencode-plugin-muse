import {
  FALLBACK_CONTEXT_LIMIT,
  FALLBACK_OUTPUT_LIMIT,
  type ModelLimits,
} from "./model-limits.js";

/**
 * How much of the conversation a full replay may carry, and how that size was
 * derived.
 *
 * The legacy basis is the pair the renderer has always used: 120k characters
 * total and an 8k cap per tool call or result. It is a character proxy, not a
 * token count. The token fields beside it are plumbing: they name the window,
 * the reserves, and the estimate a caller used so a ledger row can say which
 * one produced the decision. They are not a measured accuracy claim.
 *
 * Admission order is deliberate:
 *
 * 1. an explicit operator override (a `MUSE_*` limit) is its own basis;
 * 2. otherwise a valid host snapshot (`usedTokens` + `windowTokens`) is
 *    preferred, with the step's delta estimated on top;
 * 3. otherwise a class prior over the body this step sends;
 * 4. otherwise an unknown window keeps the legacy character proxy.
 *
 * A snapshot is used only when its numbers are finite, in range, and not
 * marked stale. A rejected snapshot is never silently treated as absent: the
 * plan says `snapshotStatus: "rejected"` and why.
 *
 * `PRIOR_CHARS_PER_TOKEN` is the plan's unmeasured fallback (v13 §D3 names
 * 2.73 for classes E1 has not measured). It is a stated default, never a
 * fitted E1 slope: E1 owns the measured table, and T11 owns publishing it.
 */
export type BudgetBasis = "host" | "prior" | "legacy" | "override";

export interface BudgetPlan {
  /**
   * Which rule produced this plan. `legacy` means the window is unknown and
   * the character caps still govern; it is not a token fit check.
   */
  readonly basis: BudgetBasis;
  /** Whole-transcript cap, in characters. */
  readonly maxTotalChars: number;
  /** Per tool-call input or tool-result output cap, in characters. */
  readonly maxToolResultChars: number;
  /** Context window in tokens: the snapshot's, the override's, or the limit. */
  readonly windowTokens: number;
  /** Tokens reserved for the model's output; includes `maxOutputTokens`. */
  readonly outputReserve: number;
  /** Estimated tokens for the tool-schema JSON offered this step. */
  readonly toolSchemaTokens: number;
  /** Image tokens priced by the caller. Zero until T9 prices them. */
  readonly imageTokens: number;
  /**
   * Estimated input tokens: `usedTokens` plus the step's delta when a snapshot
   * was used, otherwise the prior over the body this step sends. Tool schemas
   * and images are separate fields, so a consumer must add them explicitly.
   */
  readonly estimatedInputTokens: number;
  /** Host-reported context high-water mark. Never billed input. */
  readonly usedTokens?: number;
  /** How a supplied host snapshot was treated. */
  readonly snapshotStatus: "used" | "absent" | "rejected";
  /** Why a snapshot was rejected; present only when `snapshotStatus` is `rejected`. */
  readonly snapshotReason?: SnapshotRejection;
  /**
   * Whether the step may be dispatched. A legacy plan defers to the character
   * caps; otherwise the estimate plus every reserve must fit the window.
   */
  readonly admitted: boolean;
}

export type SnapshotRejection = "stale" | "incomplete" | "non-finite" | "out-of-range";

/** The host's `session/contextUsage` shape, structurally. */
export interface BudgetSnapshot {
  readonly usedTokens: number;
  readonly windowTokens?: number;
  readonly pressure?: string;
  /**
   * True when the reading belongs to a native session that has since closed.
   * The caller is the only one who can know that; the planner cannot.
   */
  readonly stale?: boolean;
}

export interface BudgetRequest {
  /** Resolved model limits; `source` decides override/known/unknown. */
  readonly limits: ModelLimits;
  /** The latest host snapshot, or null/undefined when the host sent none. */
  readonly snapshot?: BudgetSnapshot | null;
  /** Characters this step sends: the delta turn or the full-seed render. */
  readonly deltaChars: number;
  /** Characters in the tool-schema JSON offered this step. */
  readonly toolSchemaChars?: number;
  /** Image tokens already priced by the caller. */
  readonly imageTokens?: number;
}

/**
 * The unmeasured prior for turning characters into tokens. Conservative in the
 * direction that refuses early (more tokens), not the direction that overruns
 * a window. Not an E1 fit; see the file comment.
 */
export const PRIOR_CHARS_PER_TOKEN = 2.73;

const LEGACY_MAX_TOTAL_CHARS = 120_000;
const LEGACY_MAX_TOOL_RESULT_CHARS = 8_000;

export function legacyBudgetPlan(): BudgetPlan {
  return {
    basis: "legacy",
    maxTotalChars: LEGACY_MAX_TOTAL_CHARS,
    maxToolResultChars: LEGACY_MAX_TOOL_RESULT_CHARS,
    windowTokens: FALLBACK_CONTEXT_LIMIT,
    outputReserve: FALLBACK_OUTPUT_LIMIT,
    toolSchemaTokens: 0,
    imageTokens: 0,
    estimatedInputTokens: 0,
    snapshotStatus: "absent",
    admitted: true,
  };
}

/** Estimate tokens from characters with the plan's stated prior. */
export function priorTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / PRIOR_CHARS_PER_TOKEN);
}

type SnapshotVerdict =
  | { readonly status: "used"; readonly usedTokens: number; readonly windowTokens: number }
  | { readonly status: "absent" }
  | { readonly status: "rejected"; readonly reason: SnapshotRejection };

function readSnapshot(snapshot: BudgetSnapshot | null | undefined): SnapshotVerdict {
  if (snapshot === null || snapshot === undefined) return { status: "absent" };
  if (snapshot.stale === true) return { status: "rejected", reason: "stale" };
  const used = snapshot.usedTokens;
  const window = snapshot.windowTokens;
  if (typeof used !== "number" || typeof window !== "number") {
    return { status: "rejected", reason: "incomplete" };
  }
  if (!Number.isFinite(used) || !Number.isFinite(window)) {
    return { status: "rejected", reason: "non-finite" };
  }
  // A reading above the window cannot describe this context: the host rewrote
  // or swapped the session after the snapshot was taken, so it is stale.
  if (used < 0 || window <= 0 || used > window) {
    return { status: "rejected", reason: "out-of-range" };
  }
  return { status: "used", usedTokens: used, windowTokens: window };
}

function basisFor(limits: ModelLimits, snapshot: SnapshotVerdict): BudgetBasis {
  if (limits.context.source === "override") return "override";
  if (snapshot.status === "used") return "host";
  if (limits.context.source === "fallback") return "legacy";
  return "prior";
}

/**
 * Build the plan a step is admitted under.
 *
 * Pure: no session, clock, environment, or file reads. The caller passes the
 * snapshot and the resolved limits, which keeps the fit check reproducible.
 */
export function planBudget(request: BudgetRequest): BudgetPlan {
  const snapshot = readSnapshot(request.snapshot);
  const basis = basisFor(request.limits, snapshot);
  const deltaTokens = priorTokens(request.deltaChars);
  const toolSchemaTokens = priorTokens(request.toolSchemaChars ?? 0);
  const requestedImageTokens = request.imageTokens ?? 0;
  const imageTokens =
    Number.isFinite(requestedImageTokens) && requestedImageTokens > 0 ? requestedImageTokens : 0;

  const windowTokens =
    basis === "host" && snapshot.status === "used"
      ? snapshot.windowTokens
      : request.limits.context.value;
  const usedTokens = snapshot.status === "used" ? snapshot.usedTokens : undefined;
  const estimatedInputTokens = (usedTokens ?? 0) + deltaTokens;
  const outputReserve = request.limits.output.value;
  const inputTotal = estimatedInputTokens + toolSchemaTokens + imageTokens;
  // An unknown window keeps the legacy character caps: refusing on a fallback
  // window would invent a token gate the evidence cannot support. Every other
  // basis must fit its input plus the full output reserve.
  const admitted =
    basis === "legacy" ? true : outputReserve > 0 && windowTokens - inputTotal >= outputReserve;

  return {
    basis,
    maxTotalChars: LEGACY_MAX_TOTAL_CHARS,
    maxToolResultChars: LEGACY_MAX_TOOL_RESULT_CHARS,
    windowTokens,
    outputReserve,
    toolSchemaTokens,
    imageTokens,
    estimatedInputTokens,
    ...(usedTokens === undefined ? {} : { usedTokens }),
    snapshotStatus: snapshot.status,
    ...(snapshot.status === "rejected" ? { snapshotReason: snapshot.reason } : {}),
    admitted,
  };
}
