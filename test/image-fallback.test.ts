import { describe, expect, test } from "bun:test";
import {
  classifyRejection,
  completeImageRetry,
  decideImageFallback,
  newImageSession,
  parseImageSession,
  resumeImageRetry,
  type FallbackDecision,
  type ImageSessionRecord,
  type RejectionEvidence,
} from "../src/image-fallback.js";

/**
 * T10 fake-host matrix. The fake host records one entry per dispatched call;
 * the policy decides whether a second, text-only call may exist. Nothing here
 * touches a provider, the ledger, or the request path.
 */

interface Turn {
  readonly id: string;
  readonly images: number;
  readonly toolContext: readonly string[];
}

class FakeHost {
  readonly calls: Turn[] = [];
  readonly events: string[] = [];

  constructor(private readonly outcomes: Array<RejectionEvidence | "ok">) {}

  send(turn: Turn): RejectionEvidence | "ok" {
    this.calls.push(turn);
    this.events.push(`send:${turn.id}`);
    return this.outcomes.shift() ?? "ok";
  }
}

const IMAGES = 2;
const TOOL_CONTEXT = ["call-1", "result-1"];

function runScenario(options: {
  readonly evidence: RejectionEvidence | "ok";
  readonly retryEvidence?: RejectionEvidence | "ok";
  readonly images?: number;
  readonly retryAdmitted?: boolean;
  readonly openToolPair?: boolean;
  readonly session?: ImageSessionRecord;
  readonly persist?: (session: ImageSessionRecord) => void;
}) {
  const images = options.images ?? IMAGES;
  const host = new FakeHost([options.evidence, options.retryEvidence ?? "ok"]);
  let session = options.session ?? newImageSession("session-1");
  const reservations: Array<{ turn: string; price: number }> = [];
  const reserve = (turn: string) => reservations.push({ turn, price: turn === "original" ? 10 : 6 });

  const originalOutcome = host.send({
    id: "original",
    images,
    toolContext: TOOL_CONTEXT,
  });
  reserve("original");
  if (originalOutcome === "ok") throw new Error("fixture expected a rejection");

  const first: FallbackDecision = decideImageFallback({
    evidence: originalOutcome,
    session,
    attempt: 1,
    imagesInPrompt: images,
    retryAdmitted: options.retryAdmitted ?? true,
    openToolPair: options.openToolPair ?? false,
  });

  let second: FallbackDecision | undefined;
  if (first.action === "retry-text-only") {
    if (first.writeBeforeSend) {
      options.persist?.(first.session);
      host.events.push("persist:demoted");
    }
    session = first.session;
    reserve("retry");
    const retryOutcome = host.send({
      id: "retry",
      images: first.retryImages,
      toolContext: TOOL_CONTEXT,
    });
    if (retryOutcome !== "ok") {
      second = decideImageFallback({
        evidence: retryOutcome,
        session,
        attempt: 2,
        imagesInPrompt: images,
        retryAdmitted: false,
        openToolPair: false,
      });
      session = second.session;
    }
  } else {
    session = first.session;
  }

  return { host, first, second, session, reservations };
}

describe("rejection classification", () => {
  test("local validation is pre-effect by construction", () => {
    expect(classifyRejection({ kind: "local", code: "decode" })).toEqual({
      preEffect: true,
      reason: "local-decode",
    });
  });

  test("only documented provider validation with no execution evidence is pre-effect", () => {
    expect(
      classifyRejection({
        kind: "provider-validation",
        code: "image_too_large",
        documented: true,
        executionEvidence: "none",
      }),
    ).toEqual({ preEffect: true, reason: "provider-pre-effect" });
    expect(
      classifyRejection({
        kind: "provider-validation",
        code: "image_too_large",
        documented: true,
        executionEvidence: "unknown",
      }),
    ).toEqual({ preEffect: "unknown", reason: "provider-pre-effect" });
  });

  test("an intermediary 400, timeout, abort, and 5xx stay unknown", () => {
    for (const evidence of [
      { kind: "http-4xx", status: 400, executionEvidence: "none" },
      { kind: "timeout", afterHeaders: false },
      { kind: "stream-abort", tokensEmitted: 1 },
      { kind: "http-5xx", status: 502 },
    ] as const) {
      expect(classifyRejection(evidence).preEffect).toBe("unknown");
    }
  });

  test("positive execution evidence is not pre-effect", () => {
    expect(
      classifyRejection({ kind: "http-4xx", status: 400, executionEvidence: "present" }).preEffect,
    ).toBe(false);
  });
});

describe("T10 fake-host matrix", () => {
  test("M1: local decode failure sends one text-only retry and demotes", () => {
    const run = runScenario({
      evidence: { kind: "local", code: "decode" },
      images: 2,
    });
    expect(run.host.calls).toHaveLength(2);
    expect(run.host.calls[1]?.images).toBe(0);
    expect(run.first.action).toBe("retry-text-only");
    expect(run.first.writeBeforeSend).toBe(true);
    expect(run.session.state).toBe("demoted");
    expect(run.session.retries).toBe(1);
    expect(run.session.affectedImages).toBe(2);
    expect(run.first.ledger).toEqual({
      imageRetry: 1,
      imageFallbackReason: "local-decode",
      affectedImageCount: 2,
      outcome: "retry-pending",
    });
    expect(run.first.notice).toContain("[omitted: the image");
  });

  test("M2: documented pre-dispatch validation retries once", () => {
    const run = runScenario({
      evidence: {
        kind: "provider-validation",
        code: "invalid_image",
        documented: true,
        executionEvidence: "none",
      },
    });
    expect(run.host.calls).toHaveLength(2);
    expect(run.first.reason).toBe("provider-pre-effect");
    expect(run.session.state).toBe("demoted");
  });

  test("M3: an intermediary 400 is unknown, with no retry and no retry notice", () => {
    const run = runScenario({
      evidence: { kind: "http-4xx", status: 400, executionEvidence: "none" },
    });
    expect(run.host.calls).toHaveLength(1);
    expect(run.first.action).toBe("none");
    expect(run.first.preEffect).toBe("unknown");
    expect(run.first.notice).toBeUndefined();
    expect(run.first.ledger).toEqual({
      imageRetry: 0,
      affectedImageCount: 0,
      outcome: "unknown",
    });
    expect(run.session.state).toBe("enabled");
  });

  test("M4/M5: timeouts before and after headers never replay", () => {
    for (const afterHeaders of [false, true]) {
      const run = runScenario({ evidence: { kind: "timeout", afterHeaders } });
      expect(run.host.calls).toHaveLength(1);
      expect(run.first.action).toBe("none");
      expect(run.first.preEffect).toBe("unknown");
      expect(run.first.ledger.outcome).toBe("unknown");
    }
  });

  test("M6: a stream abort after the first token never replays", () => {
    const run = runScenario({ evidence: { kind: "stream-abort", tokensEmitted: 1 } });
    expect(run.host.calls).toHaveLength(1);
    expect(run.first.reason).toBe("stream-abort");
    expect(run.first.preEffect).toBe("unknown");
  });

  test("M7: a rejected retry is terminal and records the second failure", () => {
    const run = runScenario({
      evidence: { kind: "local", code: "decode" },
      retryEvidence: { kind: "http-5xx", status: 503 },
    });
    expect(run.host.calls).toHaveLength(2);
    expect(run.second?.action).toBe("demote");
    expect(run.second?.ledger.outcome).toBe("second-failure");
    expect(run.session.state).toBe("demoted");
    expect(run.session.retries).toBe(1);
    expect(run.session.secondFailure).toBe(true);
    // No third call exists.
    expect(run.host.calls.filter((call) => call.id === "retry")).toHaveLength(1);
  });

  test("M8: demotion survives restart and sends no images", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    const restored = parseImageSession(JSON.stringify(run.session));
    expect(restored.state).toBe("demoted");
    expect(restored.retries).toBe(1);

    const next = decideImageFallback({
      evidence: { kind: "local", code: "decode" },
      session: restored,
      attempt: 1,
      imagesInPrompt: 2,
      retryAdmitted: true,
      openToolPair: false,
    });
    expect(next.action).toBe("none");
    expect(next.reason).toBe("already-demoted");
    expect(next.retryImages).toBe(0);
    expect(next.session.state).toBe("demoted");
  });

  test("M9: a restart mid-retry resumes once, with no duplicate original", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    const midRetry = parseImageSession(JSON.stringify(run.session));
    expect(midRetry.pendingRetry).toBe(true);

    const resumed = resumeImageRetry(midRetry);
    expect(resumed.action).toBe("resume-retry");
    expect(resumed.images).toBe(0);
    expect(resumed.session.pendingRetry).toBe(false);
    expect(resumed.session.retries).toBe(1);
    expect(resumeImageRetry(resumed.session).action).toBe("none");

    // The completed run has exactly one original and one retry.
    expect(run.host.calls.filter((call) => call.id === "original")).toHaveLength(1);
    expect(run.host.calls.filter((call) => call.id === "retry")).toHaveLength(1);
  });

  test("M10: every image leaves, and the count is accurate", () => {
    const run = runScenario({
      evidence: { kind: "local", code: "unsupported" },
      images: 3,
    });
    expect(run.first.retryImages).toBe(0);
    expect(run.first.ledger.affectedImageCount).toBe(3);
    expect(run.first.notice).toContain("3 images");
    expect(run.host.calls[1]?.images).toBe(0);
  });

  test("M11: a budget refusal sends the original only and is recorded", () => {
    const run = runScenario({
      evidence: { kind: "local", code: "decode" },
      retryAdmitted: false,
    });
    expect(run.host.calls).toHaveLength(1);
    expect(run.first.action).toBe("none");
    expect(run.first.reason).toBe("budget");
    expect(run.first.ledger.refusal).toBe("budget");
    expect(run.first.ledger.affectedImageCount).toBe(0);
    expect(run.first.session.state).toBe("enabled");
  });

  test("M12: an open tool pair blocks the fallback", () => {
    const run = runScenario({
      evidence: { kind: "local", code: "decode" },
      openToolPair: true,
    });
    expect(run.host.calls).toHaveLength(1);
    expect(run.first.action).toBe("none");
    expect(run.first.reason).toBe("open-tool-pair");
    expect(run.first.ledger.refusal).toBe("open-tool-pair");
    expect(run.session.state).toBe("enabled");
  });
});

describe("C1-C4 checks", () => {
  test("C1: the retry preserves text and tool pairing and carries no image", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    expect(run.host.calls[1]).toEqual({
      id: "retry",
      images: 0,
      toolContext: TOOL_CONTEXT,
    });
  });

  test("C2: the original turn is appended once and the retry has its own identity", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    const ids = run.host.calls.map((call) => call.id);
    expect(ids).toEqual(["original", "retry"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("C3: both calls are reserved, including the retry", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    expect(run.reservations).toEqual([
      { turn: "original", price: 10 },
      { turn: "retry", price: 6 },
    ]);
  });

  test("C4: demotion is persisted before the retry is sent", () => {
    const persisted: ImageSessionRecord[] = [];
    const run = runScenario({
      evidence: { kind: "local", code: "decode" },
      persist: (session) => persisted.push(session),
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.state).toBe("demoted");
    expect(run.host.events).toEqual(["send:original", "persist:demoted", "send:retry"]);
  });

  test("a malformed persisted record is an error, not an enabled session", () => {
    expect(() => parseImageSession('{"state":"enabled"}')).toThrow();
    expect(() => parseImageSession("not json")).toThrow();
  });

  test("completing the retry leaves demotion durable", () => {
    const run = runScenario({ evidence: { kind: "local", code: "decode" } });
    const completed = completeImageRetry(run.session);
    expect(completed.state).toBe("demoted");
    expect(completed.pendingRetry).toBe(false);
    expect(resumeImageRetry(completed).action).toBe("none");
  });
});
