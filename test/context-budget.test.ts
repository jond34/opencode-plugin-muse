import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MuseHarnessAdapter } from "../src/adapter.js";
import {
  CACHE_SHARE_PRIOR,
  calibrateCacheShare,
  cacheEpochOf,
  legacyBudgetPlan,
  planBudget,
  PRIOR_CHARS_PER_TOKEN,
  priorTokens,
  type BudgetSnapshot,
  type CacheShareStep,
} from "../src/context-budget.js";
import type { MuseNotification, NotificationSink } from "../src/host.js";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import {
  FALLBACK_CONTEXT_LIMIT,
  FALLBACK_OUTPUT_LIMIT,
  type ModelLimits,
} from "../src/model-limits.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { MuseSessionRegistry } from "../src/session-registry.js";
import { renderTranscriptDetailed } from "../src/transcript.js";
import { appendUsage, ledgerPath, summarizeUsage, type UsageEntry } from "../src/usage-ledger.js";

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

// ------------------------------------------------- cache-share calibration (T8)

const EPOCH_A = "epoch-a";
const EPOCH_B = "epoch-b";

function shareStep(overrides: Partial<CacheShareStep> = {}): CacheShareStep {
  return {
    sessionID: "s",
    step: 1,
    input: 1_000,
    cached: 900,
    seed: "full",
    kind: "primary",
    modelServed: "muse-spark-1.3",
    epoch: EPOCH_A,
    ...overrides,
  };
}

describe("cache-share EWMA", () => {
  test("hand-computed unequal-weight fixture", () => {
    // A seeds at 0.9 over 1,000 tokens; B brings 9,000 tokens at 0.6. The
    // sample mean is 0.75, but the token-weighted EWMA is (675 + 5,400) /
    // (750 + 9,000) = 0.623076923…: B's ninefold evidence dominates.
    const a = shareStep({ step: 1, input: 1_000, cached: 900 });
    const b = shareStep({ step: 2, input: 9_000, cached: 5_400 });
    const target = shareStep({ step: 3, input: 1_000, cached: 100 });
    const estimate = calibrateCacheShare([a, b], target);
    // retained = 0.75 * 9,750 = 7,312.5 at 0.623076923…, plus 100 tokens at 0.1.
    expect(estimate.ratio).toBeCloseTo(0.5601503759398496, 12);
    expect(estimate.ratioSource).toBe("ewma");
    expect(estimate.samples).toBe(3);
    // The plain mean of the three shares (0.9, 0.6, 0.1) is 0.5333…, which is
    // not what the estimate reports.
    expect(estimate.ratio).not.toBeCloseTo((0.9 + 0.6 + 0.1) / 3, 3);
  });

  test("the relative clamp bounds one step's move from the prior ratio", () => {
    const history = [shareStep({ input: 1_000, cached: 900 })];
    // A huge low-share sample would move the raw update to ~0.1006. The
    // relative floor is 0.9 * 0.6 = 0.54, so the row stops there.
    const target = shareStep({ step: 2, input: 1_000_000, cached: 100_000 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.ratio).toBeCloseTo(0.54, 12);
  });

  test("the resulting share is clamped to [0.05, 0.95]", () => {
    expect(
      calibrateCacheShare([], shareStep({ input: 1_000, cached: 990 })).ratio,
    ).toBeCloseTo(0.95, 12);
    expect(
      calibrateCacheShare([], shareStep({ input: 1_000, cached: 10 })).ratio,
    ).toBeCloseTo(0.05, 12);
  });

  test("a model change resets rather than blending the old model", () => {
    const history = [shareStep({ input: 1_000, cached: 900 })];
    const target = shareStep({ step: 2, modelServed: "muse-ember-1.0", input: 1_000, cached: 700 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.ratioSource).toBe("seed");
    expect(estimate.ratio).toBeCloseTo(0.7, 12);
    expect(estimate.samples).toBe(1);
  });

  test("an epoch change resets even on the same served model", () => {
    const history = [shareStep({ input: 1_000, cached: 900 })];
    const target = shareStep({ step: 2, epoch: EPOCH_B, input: 1_000, cached: 700 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.ratioSource).toBe("seed");
    expect(estimate.ratio).toBeCloseTo(0.7, 12);
  });

  test("ineligible rows report the labelled prior, not another step's estimate", () => {
    const history = [shareStep({ input: 1_000, cached: 900 })];
    const cases: CacheShareStep[] = [
      shareStep({ step: 2, seed: "delta" }),
      shareStep({ step: 2, imageCount: 1 }),
      shareStep({ step: 2, cached: 0 }),
      shareStep({ step: 2, input: 0 }),
      shareStep({ step: 2, input: Number.NaN }),
      shareStep({ step: 2, cached: Number.POSITIVE_INFINITY }),
      shareStep({ step: 2, cached: 1_500 }),
      shareStep({ step: 2, kind: "title" }),
    ];
    for (const target of cases) {
      expect(calibrateCacheShare(history, target)).toMatchObject({
        ratio: CACHE_SHARE_PRIOR,
        ratioSource: "prior",
        samples: 0,
        mass: 0,
      });
    }
  });

  test("a zero or non-finite full-seed counter resets the fold", () => {
    const history = [
      shareStep({ step: 1, input: 1_000, cached: 900 }),
      shareStep({ step: 2, input: 1_000, cached: 0 }),
    ];
    const target = shareStep({ step: 3, input: 1_000, cached: 600 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.ratioSource).toBe("seed");
    expect(estimate.ratio).toBeCloseTo(0.6, 12);
  });

  test("no prior evidence seeds from the first eligible sample", () => {
    const estimate = calibrateCacheShare([], shareStep({ input: 1_000, cached: 700 }));
    expect(estimate).toMatchObject({ ratioSource: "seed", samples: 1, mass: 1_000 });
    expect(estimate.ratio).toBeCloseTo(0.7, 12);
  });

  test("an old ledger shape resets the fold instead of supplying evidence", () => {
    const history = [
      shareStep({ input: 1_000, cached: 900 }),
      shareStep({ step: 2, modelServed: null, epoch: null }),
    ];
    const target = shareStep({ step: 3, input: 1_000, cached: 200 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.ratioSource).toBe("seed");
    expect(estimate.ratio).toBeCloseTo(0.2, 12);
  });

  test("a late duplicate of one step never weights twice", () => {
    const history = [
      shareStep({ step: 1, input: 1_000, cached: 900 }),
      // A late finish carrying the same step identity must not add a sample.
      shareStep({ step: 1, input: 1_000, cached: 100 }),
    ];
    const target = shareStep({ step: 2, input: 9_000, cached: 5_400 });
    const estimate = calibrateCacheShare(history, target);
    expect(estimate.samples).toBe(2);
    expect(estimate.ratio).toBeCloseTo(0.6230769230769231, 12);
  });

  test("the epoch key is null without a served model", () => {
    expect(cacheEpochOf(undefined)).toBeNull();
    expect(
      cacheEpochOf({
        modelServed: null,
        toolsHash: "t",
        systemHash: "s",
        preambleHash: "p",
      }),
    ).toBeNull();
    expect(
      cacheEpochOf({
        modelServed: "muse-spark-1.3",
        toolsHash: "t",
        systemHash: "s",
        preambleHash: "p",
      }),
    ).not.toBeNull();
  });
});

// ------------------------------------------------- ledger entry point (T8)

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "muse-t8-"));
  dirs.push(dir);
  return { XDG_STATE_HOME: dir };
}

const traceTs = "2026-11-28T12:00:00.000Z";

function traceEntry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    ts: traceTs,
    sessionID: "trace",
    step: 1,
    kind: "primary",
    model: "muse-spark-1.3",
    input: 1_000,
    cached: 900,
    cacheWrite: 0,
    output: 10,
    toolCalls: 0,
    wallMs: 1,
    seed: "full",
    imageCount: 0,
    endpointShape: "msp",
    hostedTool: false,
    prefixKey: {
      modelRequested: "muse-spark-1.3",
      modelServed: "muse-spark-1.3",
      toolsHash: "tools-1",
      systemHash: "sys-1",
      preambleHash: "pre-1",
    },
    ...overrides,
  };
}

function traceRows(env: NodeJS.ProcessEnv): Array<Record<string, unknown>> {
  return readFileSync(ledgerPath(new Date(traceTs), env), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("cache-share calibration on the append path", () => {
  test("appendUsage folds persisted rows, labels ineligible rows prior, and resumes", async () => {
    const env = tempEnv();
    await appendUsage(traceEntry({ step: 1, input: 1_000, cached: 900 }), env);
    await appendUsage(traceEntry({ step: 2, input: 9_000, cached: 5_400 }), env);
    await appendUsage(
      traceEntry({ step: 3, input: 8_000, cached: 7_000, seed: "delta" }),
      env,
    );
    // No in-memory state: this call is a restart. It must rebuild from the
    // persisted full-seed rows and ignore the delta row in between.
    await appendUsage(traceEntry({ step: 4, input: 1_000, cached: 100 }), env);

    const rows = traceRows(env);
    expect(rows.map((row) => [row.ratioSource, row.ratio])).toEqual([
      ["seed", 0.9],
      ["ewma", 0.6230769230769231],
      ["prior", 0.05],
      ["ewma", 0.5601503759398496],
    ]);
    // Additive: the billed counters and turn identity are untouched.
    expect(rows.map((row) => row.input)).toEqual([1_000, 9_000, 8_000, 1_000]);
    expect((await summarizeUsage(ledgerPath(new Date(traceTs), env))).turns).toBe(4);
  });

  test("restart with no usable evidence keeps the labelled prior", async () => {
    const env = tempEnv();
    await appendUsage(
      traceEntry({ step: 1, input: 0, cached: 0, seed: "delta" }),
      env,
    );
    expect(traceRows(env)[0]).toMatchObject({ ratio: 0.05, ratioSource: "prior" });
  });

  test("a pre-T8 row has no served model, so the next row seeds rather than blends", async () => {
    const env = tempEnv();
    // An old row: valid counters, no prefixKey. Written by hand because the
    // current type would reject it.
    const old = {
      ts: traceTs,
      sessionID: "trace",
      step: 1,
      kind: "primary",
      model: "muse-spark-1.3",
      input: 1_000,
      cached: 900,
      cacheWrite: 0,
      output: 10,
      toolCalls: 0,
      wallMs: 1,
      seed: "full",
    };
    mkdirSync(join(env.XDG_STATE_HOME as string, "opencode-muse"), { recursive: true });
    appendFileSync(ledgerPath(new Date(traceTs), env), `${JSON.stringify(old)}\n`, { mode: 0o600 });

    await appendUsage(traceEntry({ step: 2, input: 1_000, cached: 700 }), env);
    const rows = traceRows(env);
    expect(rows[0]?.ratio).toBeUndefined();
    expect(rows[1]).toMatchObject({ ratio: 0.7, ratioSource: "seed" });
  });
});

// ------------------------------------------------- local admission entry points

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

/** A session host double that routes real MSP notifications to its sink. */
interface FakeHost extends SessionHost {
  /** Deliver a notification exactly as the host transport would. */
  emit(notification: MuseNotification): void;
}

function fakeHost(commands: RecordedCommand[]): FakeHost {
  let counter = 0;
  let turns = 0;
  let sink: NotificationSink | undefined;
  return {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: async (method: string, params: Record<string, unknown>) => {
        commands.push({ method, params });
        if (method === "turn/start") return { turnId: `native-turn-${++turns}` };
        if (method === "session/start") {
          return { session: { sessionId: `native-${counter}`, modelId: "muse-spark-1.3" } };
        }
        return {};
      },
    },
    registerSink: (value) => {
      sink = value;
    },
    unregisterSink: () => {
      sink = undefined;
    },
    emit: (notification) => sink?.handleNotification(notification),
  };
}

function request(prompt: unknown[], sessionID = "oc"): LanguageModelV3CallOptions {
  return {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: sessionID,
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
}

function harness(): {
  readonly registry: MuseSessionRegistry;
  readonly model: MuseLanguageModel;
  readonly sessions: MuseHarnessSession[];
  readonly hosts: FakeHost[];
} {
  const commands: RecordedCommand[] = [];
  const sessions: MuseHarnessSession[] = [];
  const hosts: FakeHost[] = [];
  const adapter = {
    listModels: async () => [],
    openSession: async (input: { sessionId: string; cwd: string; model?: string | null }) => {
      const host = fakeHost(commands);
      hosts.push(host);
      const session = MuseHarnessSession.fromNativeSession(
        host,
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
  return { registry, model, sessions, hosts };
}

function contextUsage(session: MuseHarnessSession, usedTokens: number, windowTokens: number): void {
  const note: MuseNotification = {
    method: "session/contextUsage",
    params: { sessionId: "native-0", usedTokens, windowTokens, pressure: "normal" },
  };
  session.handleNotification(note);
}

/** Finish the first turn so the same native session can start the next one. */
function completeTurn(host: FakeHost, turnId: string): void {
  host.emit({
    method: "turn/completed",
    params: { turnId, sessionId: "native-0", terminal: "completed" },
  });
}

const system = { role: "system", content: "sys" };
const first = { role: "user", content: [{ type: "text", text: "first" }] };
const ack = { role: "assistant", content: [{ type: "text", text: "ack" }] };
const second = { role: "user", content: [{ type: "text", text: "second" }] };

describe("budget admission on the request path", () => {
  test("a host snapshot is used and recorded on the step stats", async () => {
    const { registry, model, sessions, hosts } = harness();
    await model.doStream(request([system, first]));
    completeTurn(hosts[0] as FakeHost, "native-turn-1");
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
    const { model, sessions, hosts } = harness();
    await model.doStream(request([system, first]));
    completeTurn(hosts[0] as FakeHost, "native-turn-1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    // 50k window, 44k used leaves 6k: below the 8,192 reserve, but under the
    // 90% pressure threshold, so no rebuild hides the snapshot.
    contextUsage(sessions[0] as MuseHarnessSession, 44_000, 50_000);

    await expect(model.doStream(request([system, first, ack, second]))).rejects.toThrow(
      /no room for output/,
    );
  });
});

// --------------------------------------- served-model attribution (T8 wiring)

/**
 * The real `SessionTokenUsageParams` shape (`msp.d.ts:3000`). The session
 * reads `modelId` from here; `usage.cacheReadTokens` becomes the row's
 * `cached` counter and `promptTokens` its `input`.
 */
function usageFrame(input: {
  turnId: string;
  modelId: string | null;
  promptTokens: number;
  cachedTokens: number;
}): MuseNotification {
  const outputTokens = 10;
  return {
    method: "session/tokenUsage",
    params: {
      sessionId: "native-0",
      turnId: input.turnId,
      modelId: input.modelId,
      promptTokens: input.promptTokens,
      totalTokens: input.promptTokens + outputTokens,
      usage: {
        inputTokens: input.promptTokens,
        outputTokens,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheReadTokens: input.cachedTokens,
        cacheWriteTokens: 0,
      },
      cumulative: { cost: { usd: 0 } },
      viewCursor: "v1",
      sourceRange: {
        first: { id: "rec-1", sequence: 1 },
        last: { id: "rec-1", sequence: 1 },
        stream: { id: "native-0", kind: "session" },
      },
    },
  };
}

/** The raw `turn/completed` usage fallback shape, with no served model on it. */
function inlineUsage(promptTokens: number, cachedTokens: number): Record<string, unknown> {
  return {
    inputTokens: promptTokens,
    outputTokens: 10,
    reasoningTokens: 0,
    cachedTokens,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * A prompt with assistant/user history, which a fresh native session seeds in
 * full. A lone user message is a delta by design (`decideHistory`), so it
 * cannot produce the full-seed rows this estimator samples.
 */
const withHistory = [system, first, ack, second];

/** Read the turn rows once the async ledger append has landed. */
async function waitForRows(
  env: NodeJS.ProcessEnv,
  count: number,
): Promise<Array<Record<string, unknown>>> {
  const path = ledgerPath(new Date(), env);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const rows = readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => typeof row.type !== "string");
      if (rows.length >= count) return rows;
    } catch {
      // Not written yet (or a torn tail); retry.
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`expected ${count} ledger rows at ${path}`);
}

/** Run one real step and finish its turn, optionally reporting a model. */
async function runServedTurn(
  h: ReturnType<typeof harness>,
  prompt: unknown[],
  sessionID: string,
  frame: MuseNotification | null,
  fallbackUsage?: Record<string, unknown>,
): Promise<void> {
  await h.model.doStream(request(prompt, sessionID));
  const host = h.hosts[h.hosts.length - 1] as FakeHost;
  const turnId = `native-turn-${h.hosts.length}`;
  if (frame !== null) host.emit(frame);
  host.emit({
    method: "turn/completed",
    params: {
      turnId,
      sessionId: "native-0",
      terminal: "completed",
      ...(fallbackUsage === undefined ? {} : { usage: fallbackUsage }),
    },
  });
  await tick();
}

describe("served-model attribution on the request path", () => {
  let env: NodeJS.ProcessEnv;
  let previousState: string | undefined;
  let previousNodeEnv: string | undefined;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "muse-t8-served-"));
    dirs.push(dir);
    previousState = process.env.XDG_STATE_HOME;
    previousNodeEnv = process.env.NODE_ENV;
    process.env.XDG_STATE_HOME = dir;
    // `bun test` sets NODE_ENV=test, and `appendUsage` deliberately skips the
    // fold there. These tests exercise the real append path, so opt out.
    process.env.NODE_ENV = "e2e-served";
    env = { XDG_STATE_HOME: dir };
  });

  afterEach(() => {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  });

  test("the row takes the model its own completion reported, not the alias", async () => {
    const h = harness();
    await runServedTurn(
      h,
      withHistory,
      "oc",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-served-x",
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );

    const [row] = await waitForRows(env, 1);
    expect(row?.prefixKey).toMatchObject({
      modelRequested: "muse-spark-1.3",
      modelServed: "muse-served-x",
    });
    expect(row).toMatchObject({ input: 1_000, cached: 900, ratio: 0.9, ratioSource: "seed" });
  });

  test("a pre-schema null modelId leaves the first turn honestly null", async () => {
    const h = harness();
    await runServedTurn(
      h,
      withHistory,
      "oc",
      usageFrame({
        turnId: "native-turn-1",
        modelId: null,
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );

    expect(h.sessions[0]?.servedModelForTurn("native-turn-1")).toBeNull();
    const [row] = await waitForRows(env, 1);
    expect(row?.prefixKey).toMatchObject({ modelServed: null });
    expect(row).toMatchObject({ ratio: CACHE_SHARE_PRIOR, ratioSource: "prior" });
  });

  test("a same-model sequence produces an EWMA row on the real append path", async () => {
    const firstRun = harness();
    await runServedTurn(
      firstRun,
      withHistory,
      "oc-a",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-1.3",
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );
    const secondRun = harness();
    await runServedTurn(
      secondRun,
      withHistory,
      "oc-b",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-1.3",
        promptTokens: 9_000,
        cachedTokens: 5_400,
      }),
    );

    const rows = await waitForRows(env, 2);
    expect(rows.map((row) => [row.ratioSource, row.ratio])).toEqual([
      ["seed", 0.9],
      ["ewma", 0.6230769230769231],
    ]);
    const prefixes = rows.map((row) => row.prefixKey as Record<string, unknown>);
    // Same served model and layer hashes: one epoch, so the second row folds.
    expect(prefixes[0]?.modelServed).toBe("muse-spark-1.3");
    expect(prefixes[1]?.modelServed).toBe("muse-spark-1.3");
    expect(prefixes[0]?.toolsHash).toBe(prefixes[1]?.toolsHash);
    expect(prefixes[0]?.systemHash).toBe(prefixes[1]?.systemHash);
  });

  test("a reported model switch seeds a new epoch instead of blending", async () => {
    const firstRun = harness();
    await runServedTurn(
      firstRun,
      withHistory,
      "oc-a",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-1.3",
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );
    const secondRun = harness();
    await runServedTurn(
      secondRun,
      withHistory,
      "oc-b",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-2",
        promptTokens: 1_000,
        cachedTokens: 500,
      }),
    );

    const rows = await waitForRows(env, 2);
    expect(rows[1]?.prefixKey).toMatchObject({
      modelRequested: "muse-spark-1.3",
      modelServed: "muse-spark-2",
    });
    // The new model's own share, not the prior epoch's 0.9.
    expect(rows[1]).toMatchObject({ ratio: 0.5, ratioSource: "seed" });
  });

  test("a turn with no usage event keeps the prior instead of borrowing a model", async () => {
    const h = harness();
    await runServedTurn(h, withHistory, "oc", null, inlineUsage(1_000, 900));

    expect(h.sessions[0]?.servedModelForTurn("native-turn-1")).toBeNull();
    const [row] = await waitForRows(env, 1);
    expect(row?.prefixKey).toMatchObject({ modelServed: null });
    expect(row).toMatchObject({ ratio: CACHE_SHARE_PRIOR, ratioSource: "prior" });
  });

  test("a usage event after the terminal never backfills that row", async () => {
    const h = harness();
    await runServedTurn(h, withHistory, "oc", null, inlineUsage(1_000, 900));

    const [row] = await waitForRows(env, 1);
    expect(row?.prefixKey).toMatchObject({ modelServed: null });

    // The host finally names the model, but the row is already written and is
    // not rewritten: a late hint is not measured identity for that turn.
    const host = h.hosts[0] as FakeHost;
    host.emit(
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-late",
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );
    await tick();
    expect(h.sessions[0]?.servedModelForTurn("native-turn-1")).toBe("muse-spark-late");

    const rows = await waitForRows(env, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.prefixKey).toMatchObject({ modelServed: null });
    expect(rows[0]).toMatchObject({ ratio: CACHE_SHARE_PRIOR, ratioSource: "prior" });
  });

  test("restarting a session does not attribute the old model to a new turn", async () => {
    const firstRun = harness();
    await runServedTurn(
      firstRun,
      withHistory,
      "oc",
      usageFrame({
        turnId: "native-turn-1",
        modelId: "muse-spark-old",
        promptTokens: 1_000,
        cachedTokens: 900,
      }),
    );
    const [firstRow] = await waitForRows(env, 1);
    expect(firstRow?.prefixKey).toMatchObject({ modelServed: "muse-spark-old" });

    // A fresh process: new registry, new native session, same ledger.
    const secondRun = harness();
    await runServedTurn(secondRun, withHistory, "oc", null, inlineUsage(1_000, 900));

    expect(secondRun.sessions[0]?.servedModelForTurn("native-turn-1")).toBeNull();
    const rows = await waitForRows(env, 2);
    expect(rows[1]?.prefixKey).toMatchObject({ modelServed: null });
    expect(rows[1]).toMatchObject({ ratio: CACHE_SHARE_PRIOR, ratioSource: "prior" });
  });
});

// --------------------------------------------- T18 boundary guards (E11 review)

describe("T18 boundary guards", () => {
  describe("cache epoch identity", () => {
    const epochBase = {
      modelServed: "muse-spark-1.3",
      toolsHash: "tools",
      systemHash: "system",
      preambleHash: "preamble",
      endpointShape: "chat",
      hostedTool: false,
    } as const;

    test("every prefix layer contributes to the epoch", () => {
      const base = cacheEpochOf(epochBase);
      expect(base).not.toBeNull();
      expect(base).toBe(
        ["muse-spark-1.3", "tools", "system", "preamble", "chat", "local"].join("\u0000"),
      );
      // Omitted optional layers keep their named placeholders, and the
      // separator itself is part of the key: concatenation would let adjacent
      // fields collide.
      expect(
        cacheEpochOf({
          modelServed: "muse-spark-1.3",
          toolsHash: "tools",
          systemHash: null,
          preambleHash: null,
        }),
      ).toBe(["muse-spark-1.3", "tools", "-", "-", "unknown", "local"].join("\u0000"));
      const variants = [
        { ...epochBase, modelServed: "muse-spark-2" },
        { ...epochBase, toolsHash: "tools-2" },
        { ...epochBase, systemHash: "system-2" },
        { ...epochBase, preambleHash: "preamble-2" },
        { ...epochBase, endpointShape: "responses" },
        { ...epochBase, hostedTool: true },
      ];
      for (const variant of variants) {
        expect(cacheEpochOf(variant)).not.toBe(base);
      }
      expect(cacheEpochOf({ ...epochBase, systemHash: null })).not.toBe(base);
      expect(cacheEpochOf({ ...epochBase, preambleHash: null })).not.toBe(base);
    });

    test("two different hashes never share an epoch", () => {
      // `?? "-"` rewritten as `&& "-"` maps every non-empty hash to "-", so
      // distinct system or preamble versions would blend into one estimate.
      expect(cacheEpochOf({ ...epochBase, systemHash: "a" })).not.toBe(
        cacheEpochOf({ ...epochBase, systemHash: "b" }),
      );
      expect(cacheEpochOf({ ...epochBase, preambleHash: "a" })).not.toBe(
        cacheEpochOf({ ...epochBase, preambleHash: "b" }),
      );
      expect(cacheEpochOf({ ...epochBase, endpointShape: "a" })).not.toBe(
        cacheEpochOf({ ...epochBase, endpointShape: "b" }),
      );
      // An emptied key array ("[]") would make every model share one epoch.
      expect(cacheEpochOf({ ...epochBase, modelServed: "m1" })).not.toBe(
        cacheEpochOf({ ...epochBase, modelServed: "m2" }),
      );
      // A hosted-tool flag collapsed to a constant would merge the two shapes.
      // Assert the segment by name: a flipped predicate still keeps the two
      // values different, so inequality alone cannot catch `===` → `!==`.
      const hostedSegment = (hostedTool: boolean | undefined): string =>
        cacheEpochOf({ ...epochBase, hostedTool })!.split("\u0000").at(-1)!;
      expect(hostedSegment(false)).toBe("local");
      expect(hostedSegment(undefined)).toBe("local");
      expect(hostedSegment(true)).toBe("hosted");
    });
  });

  describe("snapshot validation", () => {
    test("an omitted snapshot is absent, not a crash", () => {
      const plan = planBudget({ limits: limits(200_000, 8_192), deltaChars: 0 });
      expect(plan.snapshotStatus).toBe("absent");
      expect(plan.basis).toBe("prior");
      expect(legacyBudgetPlan().snapshotStatus).toBe("absent");
    });

    test("out-of-range and non-finite readings are rejected", () => {
      const cases = [
        { usedTokens: 0, windowTokens: 0, reason: "out-of-range" },
        { usedTokens: 10, windowTokens: 0, reason: "out-of-range" },
        { usedTokens: -1, windowTokens: 1_000, reason: "out-of-range" },
        { usedTokens: 1_001, windowTokens: 1_000, reason: "out-of-range" },
        { usedTokens: Number.NaN, windowTokens: 1_000, reason: "non-finite" },
        { usedTokens: 10, windowTokens: Number.POSITIVE_INFINITY, reason: "non-finite" },
      ] as const;
      for (const sample of cases) {
        const plan = planBudget({
          limits: limits(200_000, 8_192),
          snapshot: sample,
          deltaChars: 0,
        });
        expect(plan.snapshotStatus).toBe("rejected");
        expect(plan.snapshotReason).toBe(sample.reason);
        expect(Object.hasOwn(plan, "usedTokens")).toBe(false);
      }
    });

    test("a zero-used reading is valid, and non-numeric counters are incomplete", () => {
      const zero = planBudget({
        limits: limits(200_000, 8_192),
        snapshot: { usedTokens: 0, windowTokens: 1_000 },
        deltaChars: 0,
      });
      expect(zero.snapshotStatus).toBe("used");
      expect(zero.usedTokens).toBe(0);

      const nonNumeric = planBudget({
        limits: limits(200_000, 8_192),
        snapshot: { usedTokens: "10", windowTokens: 1_000 } as unknown as BudgetSnapshot,
        deltaChars: 0,
      });
      expect(nonNumeric.snapshotStatus).toBe("rejected");
      expect(nonNumeric.snapshotReason).toBe("incomplete");
    });

    test("used === window is a real full reading, not out of range", () => {
      const plan = planBudget({
        limits: limits(200_000, 8_192),
        snapshot: { usedTokens: 1_000, windowTokens: 1_000 },
        deltaChars: 0,
      });
      expect(plan.snapshotStatus).toBe("used");
      expect(plan.usedTokens).toBe(1_000);
      expect(plan.windowTokens).toBe(1_000);
    });

    test("an absent reading omits optional result keys", () => {
      const plan = planBudget({
        limits: limits(200_000, 8_192),
        snapshot: null,
        deltaChars: 0,
      });
      expect(plan.snapshotStatus).toBe("absent");
      expect(Object.hasOwn(plan, "usedTokens")).toBe(false);
      expect(Object.hasOwn(plan, "snapshotReason")).toBe(false);
    });
  });

  describe("admission arithmetic", () => {
    test("an exact fit is admitted", () => {
      const plan = planBudget({
        limits: limits(10_000, 10_000),
        snapshot: { usedTokens: 0, windowTokens: 10_000 },
        deltaChars: 0,
      });
      expect(plan.basis).toBe("host");
      expect(plan.admitted).toBe(true);
    });

    test("a zero output reserve is refused on a measured basis", () => {
      const plan = planBudget({
        limits: limits(10_000, 0),
        snapshot: { usedTokens: 0, windowTokens: 10_000 },
        deltaChars: 0,
      });
      expect(plan.basis).toBe("host");
      expect(plan.admitted).toBe(false);
    });

    test("the legacy basis stays admitted even when the reserve would not fit", () => {
      const plan = planBudget({
        limits: limits(FALLBACK_CONTEXT_LIMIT, FALLBACK_OUTPUT_LIMIT, "fallback"),
        snapshot: null,
        deltaChars: 480_000,
      });
      expect(plan.basis).toBe("legacy");
      expect(plan.admitted).toBe(true);
    });

    test("an override window wins over the host snapshot window", () => {
      const plan = planBudget({
        limits: limits(50_000, 8_192, "override"),
        snapshot: { usedTokens: 1_000, windowTokens: 100_000 },
        deltaChars: 0,
      });
      expect(plan.basis).toBe("override");
      expect(plan.windowTokens).toBe(50_000);
    });
  });

  describe("cache-share evidence boundaries", () => {
    test("a 100 % cache hit is a usable sample", () => {
      const estimate = calibrateCacheShare(
        [],
        shareStep({ step: 2, input: 1_000, cached: 1_000 }),
      );
      expect(estimate.ratioSource).toBe("seed");
      expect(estimate.samples).toBe(1);
      expect(estimate.ratio).toBe(0.95);
    });

    test("a kind-less step is admissible", () => {
      const kindless: CacheShareStep = {
        sessionID: "s",
        step: 2,
        input: 1_000,
        cached: 900,
        seed: "full",
        modelServed: "muse-spark-1.3",
        epoch: EPOCH_A,
      };
      const estimate = calibrateCacheShare([], kindless);
      expect(estimate.ratioSource).toBe("seed");
      expect(estimate.samples).toBe(1);
    });

    test("an empty session id or non-finite step is not a sample", () => {
      for (const overrides of [
        { sessionID: "" },
        { step: Number.NaN },
        { step: Number.POSITIVE_INFINITY },
      ]) {
        const estimate = calibrateCacheShare([], shareStep({ step: 2, ...overrides }));
        expect(estimate.ratioSource).toBe("prior");
        expect(estimate.samples).toBe(0);
        expect(estimate.mass).toBe(0);
      }
    });

    test("an epoch transition inside history resets instead of blending", () => {
      const first = shareStep({ step: 1, input: 1_000, cached: 900, epoch: EPOCH_A });
      const second = shareStep({
        step: 2,
        input: 1_000,
        cached: 500,
        epoch: EPOCH_B,
        modelServed: "muse-spark-2",
      });
      const target = shareStep({
        step: 3,
        input: 9_000,
        cached: 5_400,
        epoch: EPOCH_B,
        modelServed: "muse-spark-2",
      });
      const estimate = calibrateCacheShare([first, second], target);
      expect(estimate.samples).toBe(2);
      expect(estimate.mass).toBe(9_750);
      expect(estimate.ratioSource).toBe("ewma");
    });

    test("two unusable step identities are not one dedup slot", () => {
      // A row with no usable (session, step) identity is skipped as a sample,
      // but its epoch still seeds or resets the fold. Giving every such row the
      // same key would silently drop the reset from the second one.
      const first = shareStep({ step: 1, input: 1_000, cached: 900, epoch: EPOCH_A });
      const unkeyedA = { ...shareStep({ step: 5, epoch: EPOCH_A }), sessionID: "" };
      const unkeyedB = { ...shareStep({ step: 5, epoch: EPOCH_B }), sessionID: "" };
      const target = shareStep({ step: 6, input: 1_000, cached: 500, epoch: EPOCH_A });
      const estimate = calibrateCacheShare([first, unkeyedA, unkeyedB], target);
      expect(estimate.samples).toBe(1);
      expect(estimate.mass).toBe(1_000);
      expect(estimate.ratio).toBe(0.5);
      expect(estimate.ratioSource).toBe("seed");
    });

    test("only a primary full seed with unusable counters resets the fold", () => {
      const seed = shareStep({ step: 1, input: 1_000, cached: 900 });
      const target = shareStep({ step: 3, input: 9_000, cached: 5_400 });
      const skipped = [
        shareStep({ step: 2, input: 0, cached: 0, kind: "primary", seed: "delta" }),
        shareStep({ step: 2, input: 0, cached: 0, kind: "delta", seed: "full" }),
      ];
      for (const row of skipped) {
        const estimate = calibrateCacheShare([seed, row], target);
        expect(estimate.samples).toBe(2);
        expect(estimate.mass).toBe(9_750);
      }
    });

    test("negative zero and non-finite character counts are not token budgets", () => {
      expect(Object.is(priorTokens(-0), -0)).toBe(false);
      expect(Object.is(priorTokens(-1), 0)).toBe(true);
      expect(priorTokens(Number.POSITIVE_INFINITY)).toBe(0);
      expect(priorTokens(Number.NaN)).toBe(0);
    });

    test("negative, negative-zero, and non-finite image counts clamp to zero", () => {
      for (const imageTokens of [-1, -0, Number.POSITIVE_INFINITY, Number.NaN]) {
        const plan = planBudget({
          limits: limits(200_000, 8_192),
          snapshot: { usedTokens: 0, windowTokens: 200_000 },
          deltaChars: 0,
          imageTokens,
        });
        expect(Object.is(plan.imageTokens, 0)).toBe(true);
      }
    });
  });
});
