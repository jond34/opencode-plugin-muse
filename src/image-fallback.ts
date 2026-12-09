import { omissionStub } from "./attachments.js";

/**
 * T10 image-rejection fallback.
 *
 * At most one disclosed text-only retry, and only for a demonstrable
 * pre-effect rejection. Anything ambiguous — a timeout, a 5xx, an
 * intermediary 4xx, a stream that started — is an unknown outcome, not proof
 * that the provider did nothing, so it is never replayed.
 *
 * The decision is pure. It says what may be sent and what must be persisted
 * first; it does not dispatch, price, or append turns. In particular, the
 * demotion is returned as state to write **before** the retry is sent, so a
 * crash between the two cannot re-enable images on restart.
 */

export type RejectionReason =
  | "local-decode"
  | "local-unsupported"
  | "local-size"
  | "provider-pre-effect"
  | "http-4xx-unknown"
  | "timeout"
  | "stream-abort"
  | "http-5xx"
  | "auth"
  | "rate-limit"
  | "quota"
  | "open-tool-pair"
  | "budget"
  | "already-demoted"
  | "second-failure";

export type RejectionEvidence =
  | { readonly kind: "local"; readonly code: "decode" | "unsupported" | "size" }
  | {
      readonly kind: "provider-validation";
      readonly code: string;
      /** Documented as pre-dispatch input validation by the provider. */
      readonly documented: boolean;
      readonly executionEvidence: "none" | "present" | "unknown";
    }
  | {
      readonly kind: "http-4xx";
      readonly status: number;
      readonly requestId?: string;
      readonly executionEvidence: "none" | "present" | "unknown";
    }
  | { readonly kind: "timeout"; readonly afterHeaders: boolean }
  | { readonly kind: "stream-abort"; readonly tokensEmitted: number }
  | { readonly kind: "http-5xx"; readonly status: number }
  | { readonly kind: "auth" }
  | { readonly kind: "rate-limit" }
  | { readonly kind: "quota" };

export type RejectionClass =
  | { readonly preEffect: true; readonly reason: RejectionReason }
  | { readonly preEffect: false; readonly reason: RejectionReason }
  | { readonly preEffect: "unknown"; readonly reason: RejectionReason }
  | { readonly preEffect: "not-image"; readonly reason: RejectionReason };

/**
 * Classify one rejection. Only documented pre-dispatch validation or a local
 * validation failure is allowed to open the retry; everything else stays
 * unknown.
 */
export function classifyRejection(evidence: RejectionEvidence): RejectionClass {
  switch (evidence.kind) {
    case "local":
      return { preEffect: true, reason: `local-${evidence.code}` };
    case "provider-validation":
      return evidence.documented && evidence.executionEvidence === "none"
        ? { preEffect: true, reason: "provider-pre-effect" }
        : { preEffect: "unknown", reason: "provider-pre-effect" };
    case "http-4xx":
      // An intermediary 400 with no execution evidence is still not proof:
      // the request may have been processed before the response was lost.
      // Only positive execution evidence proves the effect happened.
      return evidence.executionEvidence === "present"
        ? { preEffect: false, reason: "http-4xx-unknown" }
        : { preEffect: "unknown", reason: "http-4xx-unknown" };
    case "timeout":
      return { preEffect: "unknown", reason: "timeout" };
    case "stream-abort":
      return { preEffect: "unknown", reason: "stream-abort" };
    case "http-5xx":
      return { preEffect: "unknown", reason: "http-5xx" };
    case "auth":
      return { preEffect: "not-image", reason: "auth" };
    case "rate-limit":
      return { preEffect: "not-image", reason: "rate-limit" };
    case "quota":
      return { preEffect: "not-image", reason: "quota" };
  }
}

export type ImageSessionState = "enabled" | "demoted";

/**
 * The persisted part of the session. `state: "demoted"` is the durable
 * promise that images will not be sent again; `pendingRetry` is the only
 * reason a restart may send another call.
 */
export interface ImageSessionRecord {
  readonly sessionId: string;
  readonly state: ImageSessionState;
  /** 0 or 1; never reset by a restart. */
  readonly retries: 0 | 1;
  readonly reason?: RejectionReason;
  readonly affectedImages: number;
  readonly pendingRetry: boolean;
  readonly secondFailure: boolean;
  readonly updatedAt: string;
}

export function newImageSession(sessionId: string, now = "1970-01-01T00:00:00.000Z"): ImageSessionRecord {
  return {
    sessionId,
    state: "enabled",
    retries: 0,
    affectedImages: 0,
    pendingRetry: false,
    secondFailure: false,
    updatedAt: now,
  };
}

/** Parse a persisted record; a malformed record is an error, not a reset. */
export function parseImageSession(raw: string): ImageSessionRecord {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("image-fallback: session record is not an object");
  }
  const record = parsed as Partial<ImageSessionRecord>;
  if (
    typeof record.sessionId !== "string" ||
    (record.state !== "enabled" && record.state !== "demoted") ||
    (record.retries !== 0 && record.retries !== 1) ||
    typeof record.affectedImages !== "number" ||
    typeof record.pendingRetry !== "boolean" ||
    typeof record.secondFailure !== "boolean" ||
    typeof record.updatedAt !== "string"
  ) {
    throw new Error("image-fallback: session record is malformed");
  }
  return record as ImageSessionRecord;
}

export interface FallbackLedger {
  readonly imageRetry: 0 | 1;
  readonly imageFallbackReason?: RejectionReason;
  readonly affectedImageCount: number;
  /** `unknown` is explicit; a failed call is not evidence of no effect. */
  readonly outcome: "unknown" | "error" | "retry-pending" | "second-failure";
  readonly refusal?: "budget" | "open-tool-pair" | "already-demoted";
}

export interface FallbackRequest {
  readonly evidence: RejectionEvidence;
  readonly session: ImageSessionRecord;
  /** 1 when the original call failed; 2 when the one retry failed. */
  readonly attempt: 1 | 2;
  readonly imagesInPrompt: number;
  readonly retryAdmitted: boolean;
  readonly openToolPair: boolean;
  readonly now?: string;
}

export interface FallbackDecision {
  /**
   * `retry-text-only` is the single allowed replay; `none` sends nothing more;
   * `demote` is the terminal state after the retry also fails.
   */
  readonly action: "retry-text-only" | "none" | "demote";
  readonly preEffect: "yes" | "no" | "unknown" | "not-image";
  readonly reason: RejectionReason;
  /** Images carried by the retry; always zero when a retry is allowed. */
  readonly retryImages: 0;
  /** The record to persist. When `writeBeforeSend`, persist it before the call. */
  readonly session: ImageSessionRecord;
  readonly writeBeforeSend: boolean;
  readonly notice?: string;
  readonly ledger: FallbackLedger;
}

function terminal(
  request: FallbackRequest,
  action: "none" | "demote",
  reason: RejectionReason,
  preEffect: FallbackDecision["preEffect"],
  ledger: FallbackLedger,
  session: ImageSessionRecord = request.session,
): FallbackDecision {
  return { action, preEffect, reason, retryImages: 0, session, writeBeforeSend: false, ledger };
}

/**
 * Decide the next call after one rejected image request. A pre-effect
 * rejection persists `demoted` and returns one text-only retry; the retry's own
 * rejection is terminal and records the second failure.
 */
export function decideImageFallback(request: FallbackRequest): FallbackDecision {
  const now = request.now ?? "1970-01-01T00:00:00.000Z";
  const classified = classifyRejection(request.evidence);

  if (classified.preEffect === "not-image") {
    return terminal(request, "none", classified.reason, "not-image", {
      imageRetry: 0,
      affectedImageCount: 0,
      outcome: "error",
    });
  }
  if (request.openToolPair) {
    return terminal(request, "none", "open-tool-pair", "unknown", {
      imageRetry: 0,
      affectedImageCount: 0,
      outcome: "unknown",
      refusal: "open-tool-pair",
    });
  }
  if (request.session.state === "demoted" && request.attempt === 1) {
    // A demoted session should not have sent images at all; do not retry.
    return terminal(request, "none", "already-demoted", "unknown", {
      imageRetry: request.session.retries,
      affectedImageCount: request.session.affectedImages,
      outcome: "unknown",
      refusal: "already-demoted",
    });
  }
  if (request.attempt === 2) {
    const session: ImageSessionRecord = {
      ...request.session,
      state: "demoted",
      pendingRetry: false,
      secondFailure: true,
      updatedAt: now,
    };
    return terminal(
      request,
      "demote",
      "second-failure",
      classified.preEffect === true ? "yes" : "unknown",
      {
        imageRetry: 1,
        imageFallbackReason: request.session.reason,
        affectedImageCount: request.session.affectedImages,
        outcome: "second-failure",
      },
      session,
    );
  }
  if (classified.preEffect !== true) {
    const preEffect: FallbackDecision["preEffect"] =
      classified.preEffect === false ? "no" : classified.preEffect;
    return terminal(request, "none", classified.reason, preEffect, {
      imageRetry: 0,
      affectedImageCount: 0,
      outcome: "unknown",
    });
  }
  if (request.session.retries >= 1) {
    return terminal(request, "none", "already-demoted", "yes", {
      imageRetry: 1,
      imageFallbackReason: request.session.reason,
      affectedImageCount: request.session.affectedImages,
      outcome: "unknown",
      refusal: "already-demoted",
    });
  }
  if (!request.retryAdmitted) {
    return terminal(request, "none", "budget", "yes", {
      imageRetry: 0,
      imageFallbackReason: classified.reason,
      // No image left the prompt when the retry was refused.
      affectedImageCount: 0,
      outcome: "unknown",
      refusal: "budget",
    });
  }

  const session: ImageSessionRecord = {
    sessionId: request.session.sessionId,
    state: "demoted",
    retries: 1,
    reason: classified.reason,
    affectedImages: request.imagesInPrompt,
    pendingRetry: true,
    secondFailure: false,
    updatedAt: now,
  };
  return {
    action: "retry-text-only",
    preEffect: "yes",
    reason: classified.reason,
    retryImages: 0,
    session,
    // C4: the demotion is durable before the retry leaves the process.
    writeBeforeSend: true,
    notice: omissionStub({
      kind: "image",
      quantity: `${request.imagesInPrompt} image${request.imagesInPrompt === 1 ? "" : "s"}`,
      recovery: "ask the user to attach them again once images are re-enabled",
    }),
    ledger: {
      imageRetry: 1,
      imageFallbackReason: classified.reason,
      affectedImageCount: request.imagesInPrompt,
      outcome: "retry-pending",
    },
  };
}

export interface RetryResume {
  readonly action: "resume-retry" | "none";
  readonly images: 0;
  readonly session: ImageSessionRecord;
}

/**
 * On restart, exactly one pending retry may resume. The retry count is not
 * reset, and a completed or absent retry resumes nothing.
 */
export function resumeImageRetry(
  session: ImageSessionRecord,
  now = "1970-01-01T00:00:00.000Z",
): RetryResume {
  if (session.state === "demoted" && session.pendingRetry) {
    return {
      action: "resume-retry",
      images: 0,
      session: { ...session, pendingRetry: false, updatedAt: now },
    };
  }
  return { action: "none", images: 0, session };
}

/** Mark the one retry complete; no third call can follow. */
export function completeImageRetry(
  session: ImageSessionRecord,
  now = "1970-01-01T00:00:00.000Z",
): ImageSessionRecord {
  return { ...session, pendingRetry: false, updatedAt: now };
}
