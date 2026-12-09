/**
 * The narrow, offline decision rule for a failed `turn/steer`.
 *
 * A parsed MSP error frame is only "the server spoke"; it is not a proof that
 * nothing was applied. The only safe fall-through is a settled refusal of the
 * exact command we sent, with no field that could denote an uncertain or
 * partially applied outcome. Everything else fails closed: keep the active
 * turn and let the step fail rather than deliver the same text a second time.
 *
 * This module is deliberately pure and imports no SDK or plugin package: it
 * inspects a structural shape so it can be exercised exhaustively offline.
 */

/** Code + kind of the one durable settlement we accept. */
export const COMMAND_REJECTED_CODE = -32030;
export const COMMAND_REJECTED_KIND = "commandRejected";

/** The structural subset of an MSP error this rule reads. */
export interface SteerRejectionShape {
  readonly code?: unknown;
  readonly kind?: unknown;
  readonly data?: unknown;
}

/**
 * True only when `error` is a command rejection for `expectedCommandId` with
 * no uncertainty field. `reason` and `stopRefusal` are free-form additive
 * detail; their mere presence vetoes fall-through (fail closed).
 */
export function isProvenUnsentSteerError(error: unknown, expectedCommandId: string): boolean {
  if (typeof expectedCommandId !== "string" || expectedCommandId.length === 0) return false;
  if (error === null || typeof error !== "object") return false;

  const rejection = error as SteerRejectionShape;
  if (rejection.code !== COMMAND_REJECTED_CODE) return false;
  if (rejection.kind !== COMMAND_REJECTED_KIND) return false;

  const data = rejection.data;
  if (data === null || typeof data !== "object") return false;
  const detail = data as Record<string, unknown>;

  // Any uncertainty field present is a veto, whatever its value.
  if ("reason" in detail || "stopRefusal" in detail) return false;

  return typeof detail.commandId === "string" && detail.commandId === expectedCommandId;
}

/**
 * Marker rethrown by `steerTurn` only after the rule above proves the steer
 * was rejected before application. The language layer uses it to reopen the
 * start gate; it carries the original error for diagnostics.
 */
export class ProvenUnsentSteerError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super("turn/steer was rejected before application");
    this.name = "ProvenUnsentSteerError";
    this.cause = cause;
  }
}
