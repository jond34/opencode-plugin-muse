import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { toTokenUsage } from "../src/events.js";
import type { MuseNotification } from "../src/host.js";
import { allImages, fullConversationText } from "../src/prompt.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { toAIUsage } from "../src/session-registry.js";

function fakeHost(): SessionHost {
  return {
    connection: {
      mintCommandId: () => "cmd-usage",
      command: async () => ({}),
    },
    registerSink: () => {},
    unregisterSink: () => {},
  };
}

async function replayFrames(frames: MuseNotification[]) {
  const session = MuseHarnessSession.fromNativeSession(
    fakeHost(),
    { sessionId: "usage", cwd: "/tmp" },
    "native-session",
  );
  const events: unknown[] = [];
  const collecting = (async () => {
    for await (const event of session.subscribe()) events.push(event);
  })();
  for (const frame of frames) session.handleNotification(frame);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await session.close();
  await collecting;
  return { session, events };
}

async function replayFixture(name: string) {
  const text = await readFile(`test/fixtures/${name}.jsonl`, "utf8");
  const frames = text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as MuseNotification);
  return replayFrames(frames);
}

function terminalOf(events: unknown[]) {
  const terminal = events.find(
    (event): event is { type: "turn.terminal"; turn: { tokenUsage?: Record<string, number | undefined> } } =>
      (event as { type?: string }).type === "turn.terminal",
  );
  if (!terminal) throw new Error("expected a turn.terminal event");
  return terminal.turn.tokenUsage;
}

describe("usage accounting", () => {
  test("toTokenUsage maps split cache counters", () => {
    expect(
      toTokenUsage({ inputTokens: 100, outputTokens: 10, reasoningTokens: 2, cachedTokens: 60 }),
    ).toEqual({ inputTokens: 100, outputTokens: 10, reasoningTokens: 2, cachedInputTokens: 60, totalTokens: 110 });
    expect(
      toTokenUsage({ inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cachedTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 5 }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      reasoningTokens: 0,
      cachedInputTokens: 40,
      cacheWriteTokens: 5,
      totalTokens: 110,
    });
    expect(toTokenUsage(undefined)).toBeUndefined();
    expect(toTokenUsage(null)).toBeUndefined();
  });

  test("toAIUsage splits fresh and cached input, and text and reasoning output", () => {
    expect(toAIUsage({})).toEqual({
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    });
    expect(
      toAIUsage({ inputTokens: 34751, cachedInputTokens: 34417, outputTokens: 549, reasoningTokens: 453 }),
    ).toEqual({
      inputTokens: { total: 34751, noCache: 334, cacheRead: 34417, cacheWrite: undefined },
      outputTokens: { total: 549, text: 96, reasoning: 453 },
    });
    expect(
      toAIUsage({ inputTokens: 100, cachedInputTokens: 60, cacheWriteTokens: 5, outputTokens: 10 }),
    ).toEqual({
      inputTokens: { total: 100, noCache: 35, cacheRead: 60, cacheWrite: 5 },
      outputTokens: { total: 10, text: 10, reasoning: undefined },
    });
  });

  test("simple turn reports its session/tokenUsage on the terminal", async () => {
    const { events } = await replayFixture("simple");
    expect(terminalOf(events)).toMatchObject({
      inputTokens: 18721,
      outputTokens: 17,
      reasoningTokens: 7,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 18738,
    });
  });

  test("multi-completion turn keeps the last context and sums completions", async () => {
    const { events } = await replayFixture("tool");
    expect(terminalOf(events)).toMatchObject({
      inputTokens: 34751,
      outputTokens: 89 + 309 + 254 + 158 + 549,
      reasoningTokens: 17 + 196 + 185 + 86 + 453,
      cachedInputTokens: 34417,
      cacheWriteTokens: 0,
      totalTokens: 35300,
    });
  });

  test("a repeated report of the same completion is not counted twice", async () => {
    const report = (totalTokens: number, outputTokens: number) => ({
      method: "session/tokenUsage",
      params: {
        turnId: "t1",
        sessionId: "native-session",
        promptTokens: 100,
        totalTokens,
        usage: {
          inputTokens: 100,
          outputTokens,
          reasoningTokens: 1,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    });
    const { events } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      report(110, 10),
      report(110, 10),
      { method: "turn/completed", params: { turnId: "t1", sessionId: "native-session", terminal: "completed" } },
    ]);
    expect(terminalOf(events)).toMatchObject({ inputTokens: 100, outputTokens: 10, totalTokens: 110 });
  });

  test("served identity comes from session/tokenUsage.modelId for that turn", async () => {
    const usage = (modelId: string | null) => ({
      method: "session/tokenUsage" as const,
      params: {
        turnId: "t1",
        sessionId: "native-session",
        modelId,
        promptTokens: 100,
        totalTokens: 110,
        usage: { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cachedTokens: 0 },
      },
    });
    const { session } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      usage("muse-served-1"),
      usage("muse-served-1"),
    ]);
    expect(session.servedModelForTurn("t1")).toBe("muse-served-1");
    // An unknown turn has no identity; nothing is carried across turns.
    expect(session.servedModelForTurn("t2")).toBeNull();
  });

  test("two models inside one turn are ambiguous and stay null", async () => {
    const { session } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      {
        method: "session/tokenUsage",
        params: {
          turnId: "t1",
          sessionId: "native-session",
          modelId: "muse-served-1",
          promptTokens: 100,
          totalTokens: 110,
          usage: { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cachedTokens: 0 },
        },
      },
      {
        method: "session/tokenUsage",
        params: {
          turnId: "t1",
          sessionId: "native-session",
          modelId: "muse-served-2",
          promptTokens: 50,
          totalTokens: 60,
          usage: { inputTokens: 50, outputTokens: 10, reasoningTokens: 0, cachedTokens: 0 },
        },
      },
    ]);
    expect(session.servedModelForTurn("t1")).toBeNull();
  });

  test("a pre-schema null modelId is unreported, not an identity", async () => {
    const { session } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      {
        method: "session/tokenUsage",
        params: {
          turnId: "t1",
          sessionId: "native-session",
          modelId: null,
          promptTokens: 100,
          totalTokens: 110,
          usage: { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cachedTokens: 0 },
        },
      },
    ]);
    expect(session.servedModelForTurn("t1")).toBeNull();
  });

  test("a captured host fixture names the served model per turn", async () => {
    const { session } = await replayFixture("simple");
    expect(session.servedModelForTurn("01a1ca16-36bb-7000-a26c-9585750b1528")).toBe(
      "muse-spark-1.3",
    );
  });

  test("prices a turn from cumulative cost and sums billed prompt tokens", async () => {
    const report = (totalTokens: number, promptTokens: number, outputTokens: number, usd: number, partial = false) => ({
      method: "session/tokenUsage" as const,
      params: {
        turnId: "t1",
        sessionId: "native-session",
        promptTokens,
        totalTokens,
        cumulative: { cost: { usd, partial } },
        usage: {
          inputTokens: promptTokens,
          outputTokens,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    });
    const { events } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      report(110, 10_000, 10, 0.01),
      report(220, 12_000, 20, 0.03, true),
      { method: "turn/completed", params: { turnId: "t1", sessionId: "native-session", terminal: "completed" } },
    ]);
    expect(terminalOf(events)).toMatchObject({
      // Context is the last report; billing is the sum of both completions.
      inputTokens: 12_000,
      billedPromptTokens: 22_000,
      costUsd: 0.03,
      costPartial: true,
    });
  });

  test("turn/completed usage is the fallback when no tokenUsage arrived", async () => {
    const { events } = await replayFrames([
      { method: "turn/started", params: { turnId: "t1", sessionId: "native-session" } },
      {
        method: "turn/completed",
        params: {
          turnId: "t1",
          sessionId: "native-session",
          terminal: "completed",
          usage: { inputTokens: 50, outputTokens: 5, reasoningTokens: 0, cachedTokens: 0 },
        },
      },
    ]);
    expect(terminalOf(events)).toMatchObject({ inputTokens: 50, outputTokens: 5 });
  });

  test("session/contextUsage is retained on the session", async () => {
    const { session } = await replayFrames([
      {
        method: "session/contextUsage",
        params: { sessionId: "native-session", usedTokens: 18989, windowTokens: 1007997, pressure: "normal" },
      },
    ]);
    expect(session.contextUsage).toEqual({ usedTokens: 18989, windowTokens: 1007997, pressure: "normal" });
  });

  test("prompt helpers reseed a rewritten history", () => {
    const prompt = [
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "ack" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ] as never;
    expect(fullConversationText(prompt)).toBe("sys\n\nfirst\n\nack\n\nsecond");
    expect(allImages([{ role: "user", content: "no files" }] as never)).toEqual([]);
  });
});
