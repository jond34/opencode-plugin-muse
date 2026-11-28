import { describe, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MuseHarnessAdapter } from "../src/adapter.js";
import {
  legacyBudgetPlan,
  planBudget,
  PRIOR_CHARS_PER_TOKEN,
  priorTokens,
} from "../src/context-budget.js";
import type { MuseNotification } from "../src/host.js";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import {
  FALLBACK_CONTEXT_LIMIT,
  FALLBACK_OUTPUT_LIMIT,
  type ModelLimits,
} from "../src/model-limits.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { MuseSessionRegistry } from "../src/session-registry.js";
import { renderTranscriptDetailed } from "../src/transcript.js";

function limits(
  context: number,
  output: number,
  contextSource: "catalog" | "table" | "override" | "fallback" = "catalog",
): ModelLimits {
  return {
    context: { value: context, source: contextSource },
    output: { value: output, source: "catalog" },
  };
}

describe("budget plan", () => {
  test("the legacy basis is the pair the renderer has always used", () => {
    const plan = legacyBudgetPlan();
    expect(plan).toMatchObject({
      basis: "legacy",
      maxTotalChars: 120_000,
      maxToolResultChars: 8_000,
      windowTokens: FALLBACK_CONTEXT_LIMIT,
      outputReserve: FALLBACK_OUTPUT_LIMIT,
      admitted: true,
    });
  });

  test("the renderer defaults match the legacy plan", () => {
    const block = { role: "assistant", content: [{ type: "text", text: "x".repeat(9_000) }] };
    const prompt = [block, { role: "user", content: [{ type: "text", text: "go" }] }] as never;
    const rendered = renderTranscriptDetailed(prompt, {
      maxToolResultChars: legacyBudgetPlan().maxToolResultChars,
    });
    // 9,000 chars in an assistant text block is not a tool output, so the
    // per-block cap does not apply; the total plan is what must fit.
    expect(rendered.text.length).toBeLessThanOrEqual(legacyBudgetPlan().maxTotalChars);
    expect(rendered.truncated).toBe(false);
  });

  test("a valid host snapshot short-circuits the estimate and is recorded", () => {
    // The snapshot's window wins over the catalog's 200k: it is what the host
    // says this session has, not what the model could theoretically take.
    const plan = planBudget({
      limits: limits(200_000, 8_192),
      snapshot: { usedTokens: 10_000, windowTokens: 100_000, pressure: "normal" },
      deltaChars: 2_730,
    });
    expect(plan.basis).toBe("host");
    expect(plan.snapshotStatus).toBe("used");
    expect(plan.usedTokens).toBe(10_000);
    expect(plan.windowTokens).toBe(100_000);
    expect(plan.estimatedInputTokens).toBe(10_000 + priorTokens(2_730));
    expect(plan.admitted).toBe(true);
  });

  test("absent snapshot falls back to the prior and says so", () => {
    const plan = planBudget({
      limits: limits(200_000, 8_192),
      snapshot: null,
      deltaChars: 2_730,
    });
    expect(plan.basis).toBe("prior");
    expect(plan.snapshotStatus).toBe("absent");
    expect(plan.usedTokens).toBeUndefined();
    expect(plan.windowTokens).toBe(200_000);
    expect(plan.estimatedInputTokens).toBe(priorTokens(2_730));
    expect(plan.estimatedInputTokens).toBe(Math.ceil(2_730 / PRIOR_CHARS_PER_TOKEN));
    expect(plan.admitted).toBe(true);
  });

  test("unknown window keeps the legacy basis and does not token-gate", () => {
    const plan = planBudget({
      limits: limits(FALLBACK_CONTEXT_LIMIT, FALLBACK_OUTPUT_LIMIT, "fallback"),
      snapshot: null,
      deltaChars: 120_000,
    });
    expect(plan.basis).toBe("legacy");
    expect(plan.windowTokens).toBe(FALLBACK_CONTEXT_LIMIT);
    // The fallback window is unknown, not measured, so the character caps
    // decide; a token fit check here would invent a gate.
    expect(plan.admitted).toBe(true);
  });

  test("a turn with no output room is not admitted", () => {
    const plan = planBudget({
      limits: limits(200_000, 8_192),
      snapshot: { usedTokens: 95_000, windowTokens: 100_000, pressure: "normal" },
      deltaChars: 0,
    });
    expect(plan.basis).toBe("host");
    // 100k - 95k leaves 5k, less than the 8,192 output reserve.
    expect(plan.admitted).toBe(false);
  });

  test("a stale snapshot is rejected rather than used", () => {
    const plan = planBudget({
      limits: limits(200_000, 8_192),
      snapshot: { usedTokens: 10_000, windowTokens: 100_000, stale: true },
      deltaChars: 2_730,
    });
    expect(plan.snapshotStatus).toBe("rejected");
    expect(plan.snapshotReason).toBe("stale");
    expect(plan.usedTokens).toBeUndefined();
    expect(plan.basis).toBe("prior");
  });

  test("a non-finite or out-of-range snapshot is rejected explicitly", () => {
    const base = { limits: limits(200_000, 8_192), deltaChars: 0 };
    expect(
      planBudget({ ...base, snapshot: { usedTokens: Number.NaN, windowTokens: 100_000 } }),
    ).toMatchObject({ snapshotStatus: "rejected", snapshotReason: "non-finite", basis: "prior" });
    expect(
      planBudget({ ...base, snapshot: { usedTokens: 10_000, windowTokens: Infinity } }),
    ).toMatchObject({ snapshotStatus: "rejected", snapshotReason: "non-finite" });
    expect(planBudget({ ...base, snapshot: { usedTokens: 10_000 } })).toMatchObject({
      snapshotStatus: "rejected",
      snapshotReason: "incomplete",
    });
    expect(
      planBudget({ ...base, snapshot: { usedTokens: 120_000, windowTokens: 100_000 } }),
    ).toMatchObject({ snapshotStatus: "rejected", snapshotReason: "out-of-range" });
  });

  test("an explicit operator override is its own basis", () => {
    const plan = planBudget({
      limits: limits(64_000, 2_048, "override"),
      snapshot: null,
      deltaChars: 1_000,
    });
    expect(plan.basis).toBe("override");
    expect(plan.windowTokens).toBe(64_000);
    expect(plan.outputReserve).toBe(2_048);
    expect(plan.admitted).toBe(true);
  });

  test("the reserve is the resolved max output, and schemas are separate", () => {
    const plan = planBudget({
      limits: limits(100_000, 8_192),
      snapshot: { usedTokens: 90_000, windowTokens: 100_000 },
      deltaChars: 0,
      toolSchemaChars: 2_730,
      imageTokens: 1_000,
    });
    expect(plan.outputReserve).toBe(8_192);
    expect(plan.toolSchemaTokens).toBe(priorTokens(2_730));
    expect(plan.imageTokens).toBe(1_000);
    // Input, schemas, and images must all fit beside the full output reserve.
    expect(plan.admitted).toBe(false);
  });
});

// ------------------------------------------------- local admission entry points

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

function fakeHost(commands: RecordedCommand[]): SessionHost {
  let counter = 0;
  return {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: async (method: string, params: Record<string, unknown>) => {
        commands.push({ method, params });
        if (method === "turn/start") return { turnId: "native-turn" };
        if (method === "session/start") {
          return { session: { sessionId: `native-${counter}`, modelId: "muse-spark-1.3" } };
        }
        return {};
      },
    },
    registerSink: () => {},
    unregisterSink: () => {},
  };
}

function request(prompt: unknown[]): LanguageModelV3CallOptions {
  return {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: "oc",
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
}

function harness(): {
  readonly registry: MuseSessionRegistry;
  readonly model: MuseLanguageModel;
  readonly sessions: MuseHarnessSession[];
} {
  const commands: RecordedCommand[] = [];
  const sessions: MuseHarnessSession[] = [];
  const adapter = {
    listModels: async () => [],
    openSession: async (input: { sessionId: string; cwd: string; model?: string | null }) => {
      const session = MuseHarnessSession.fromNativeSession(
        fakeHost(commands),
        { sessionId: input.sessionId, cwd: input.cwd, model: input.model ?? null },
        `native-${sessions.length}`,
      );
      sessions.push(session);
      return session;
    },
  } as unknown as MuseHarnessAdapter;
  const registry = new MuseSessionRegistry(adapter);
  // A known catalog window and output keep the plan deterministic; only the
  // snapshot changes between the two requests.
  const model = new MuseLanguageModel(
    "muse-spark-1.3",
    { contextLimit: 200_000, outputLimit: 8_192 },
    registry,
    "muse",
  );
  return { registry, model, sessions };
}

function contextUsage(session: MuseHarnessSession, usedTokens: number, windowTokens: number): void {
  const note: MuseNotification = {
    method: "session/contextUsage",
    params: { sessionId: "native-0", usedTokens, windowTokens, pressure: "normal" },
  };
  session.handleNotification(note);
}

/** Finish the first turn so the same native session can start the next one. */
function completeTurn(session: MuseHarnessSession): void {
  session.handleNotification({
    method: "turn/completed",
    params: { turnId: "native-turn", terminal: "completed" },
  });
}

const system = { role: "system", content: "sys" };
const first = { role: "user", content: [{ type: "text", text: "first" }] };
const ack = { role: "assistant", content: [{ type: "text", text: "ack" }] };
const second = { role: "user", content: [{ type: "text", text: "second" }] };

describe("budget admission on the request path", () => {
  test("a host snapshot is used and recorded on the step stats", async () => {
    const { registry, model, sessions } = harness();
    await model.doStream(request([system, first]));
    completeTurn(sessions[0] as MuseHarnessSession);
    await new Promise((resolve) => setTimeout(resolve, 5));
    contextUsage(sessions[0] as MuseHarnessSession, 10_000, 100_000);

    const secondStream = await model.doStream(request([system, first, ack, second]));
    await secondStream.stream.cancel();

    const stats = registry.peek("oc")?.lastStepStats;
    expect(stats?.basis).toBe("host");
    expect(stats?.budgetBasis).toBe("plan");
    expect(stats?.usedTokens).toBe(10_000);
    // The delta is estimated on top of the host's high-water mark.
    expect(stats?.estimatedInputTokens).toBeGreaterThanOrEqual(10_000);
  });

  test("a step with no output room is refused before dispatch", async () => {
    const { model, sessions } = harness();
    await model.doStream(request([system, first]));
    completeTurn(sessions[0] as MuseHarnessSession);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // 50k window, 44k used leaves 6k: below the 8,192 reserve, but under the
    // 90% pressure threshold, so no rebuild hides the snapshot.
    contextUsage(sessions[0] as MuseHarnessSession, 44_000, 50_000);

    await expect(model.doStream(request([system, first, ack, second]))).rejects.toThrow(
      /no room for output/,
    );
  });
});
