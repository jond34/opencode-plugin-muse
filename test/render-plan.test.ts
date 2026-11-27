import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { renderTranscriptDetailed, type TranscriptRender } from "../src/transcript.js";

/**
 * T1: suffix retention as a ladder.
 *
 * These cases pin the properties the plan promises, not the implementation:
 * the newest turn is last, the first user message survives when it can, the
 * markers are in the text they describe, the seam stays put until it must move,
 * and the legacy prefix fill still obeys the same cap and disclosure contract
 * while it is still selectable.
 */

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const call = (id: string, input: string = id) => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "lookup", input: { q: input } }],
});
const result = (id: string, value: string) => ({
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: id, toolName: "lookup", output: { type: "text", value } },
  ],
});

const asPrompt = (messages: unknown[]) => messages as unknown as LanguageModelV3Prompt;

/** A turn is a user message plus every assistant/tool message until the next. */
const turn = (label: string, body: string) => [user(label), call(`${label}-c`), result(`${label}-c`, body)];

const conversation = (turns: Array<[string, string]>, newest?: string) => {
  const messages: unknown[] = [];
  for (const [label, body] of turns) messages.push(...turn(label, body));
  if (newest !== undefined) messages.push(user(newest));
  return asPrompt(messages);
};

/**
 * Markers are emitted at the position of the loss, each at the start of a line.
 * The harness note opens with a bracket too, and it is framing, not a loss.
 */
const markerLines = (rendered: TranscriptRender): number =>
  rendered.text
    .split("\n")
    .filter((line) => line.startsWith("[") && !line.startsWith("[harness")).length;

/** Text with no `[` and no line breaks, so it can never look like a marker. */
const PLAIN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?(){}<>-_=+*/'".split("");
const plainText = (maxLength: number, minLength = 0) =>
  fc
    .array(fc.constantFrom(...PLAIN_ALPHABET), { minLength, maxLength })
    .map((chars) => chars.join(""));

const priorFlag = process.env.MUSE_CONTEXT_INTEGRITY;
const useIntegrity = (enabled: boolean): void => {
  if (enabled) delete process.env.MUSE_CONTEXT_INTEGRITY;
  else process.env.MUSE_CONTEXT_INTEGRITY = "0";
};

beforeEach(() => {
  useIntegrity(true);
});

afterEach(() => {
  if (priorFlag === undefined) delete process.env.MUSE_CONTEXT_INTEGRITY;
  else process.env.MUSE_CONTEXT_INTEGRITY = priorFlag;
});

const randomPrompt = fc
  .tuple(
    plainText(200),
    fc.array(fc.tuple(plainText(60), plainText(400)), { maxLength: 8 }),
    plainText(400),
  )
  .map(([first, turns, last]) => {
    const messages: unknown[] = [user(first)];
    turns.forEach(([input, value], index) => {
      messages.push(call(`t${index}`, input), result(`t${index}`, value));
    });
    messages.push(user(last));
    return asPrompt(messages);
  });

describe("T1: the plan keeps the newest turn and discloses every loss", () => {
  test("the newest user message is the last content block when nothing forces a clip", () => {
    fc.assert(
      fc.property(
        plainText(40, 1),
        fc.array(plainText(400), { maxLength: 6 }),
        (newest, bodies) => {
          const prompt = conversation(
            bodies.map((body, index): [string, string] => [`t${index}`, body]),
            newest,
          );
          const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 10_000 });
          expect(rendered.text.endsWith(newest)).toBe(true);
          expect(rendered.level).toBe(0);
          expect(rendered.markers).toBe(0);
          // The harness note mentions `[truncated: ...]` in prose; only a line
          // that opens a bracketed notice is a marker.
          expect(markerLines(rendered)).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("the first user message survives whenever the newest turn beside it fits", () => {
    const prompt = asPrompt([
      ...turn("HEAD-SENTINEL", "w".repeat(2_000)),
      assistant("done"),
      user("NEWEST"),
    ]);
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 400 });
    expect(rendered.text).toContain("HEAD-SENTINEL");
    expect(rendered.text.endsWith("NEWEST")).toBe(true);
    expect(rendered.markers).toBeGreaterThan(0);
  });

  test("level 4 emits exactly one gap marker and never more", () => {
    const prompt = conversation([["old", "x".repeat(600)]], "z".repeat(500));
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 80 });
    expect(rendered.level).toBe(4);
    expect(rendered.markers).toBe(1);
    expect(markerLines(rendered)).toBe(1);
    expect(rendered.charsOmitted).toBeGreaterThan(0);
    expect(rendered.text.startsWith("old")).toBe(true);
    expect(rendered.text.endsWith("zzz")).toBe(true);
  });

  test("markers in the text are exactly the markers the ledger reports", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        expect(markerLines(rendered)).toBe(rendered.markers);
      }),
      { numRuns: 200 },
    );
  });

  test("toolBlocks counts the blocks actually present, not the ones planned", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        const opens =
          (rendered.text.match(/<tool_call id=/g)?.length ?? 0) +
          (rendered.text.match(/<tool_result id=/g)?.length ?? 0);
        expect(rendered.toolBlocks).toBe(opens);
      }),
      { numRuns: 200 },
    );
  });

  test("a cap too small for any notice is reported, not rendered as a quiet empty body", () => {
    const prompt = conversation([["old", "x"]], "newest question");
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 0 });
    expect(rendered.text).toBe("");
    expect(rendered.markers).toBe(0);
    expect(rendered.truncated).toBe(false);
    expect(rendered.budgetUnachievable).toBe(true);
    expect(rendered.charsOmitted).toBeGreaterThan(0);
  });

  test("a cap at the marker floor still discloses, a smaller one reports instead", () => {
    const prompt = asPrompt([
      user("HEAD-SENTINEL"),
      call("t0", "x".repeat(40)),
      result("t0", "y".repeat(40)),
      user(""),
    ]);
    const floored = renderTranscriptDetailed(prompt, { maxTotalChars: 10 });
    expect(floored.text).toBe("[truncated");
    expect(floored.truncated).toBe(true);
    expect(floored.markers).toBe(1);

    const tiny = renderTranscriptDetailed(prompt, { maxTotalChars: 3 });
    expect(tiny.text.length).toBeLessThanOrEqual(3);
    expect(tiny.truncated).toBe(false);
    expect(tiny.markers).toBe(0);
    expect(tiny.budgetUnachievable).toBe(true);
  });

  test("the seam and level hold one turn apart when the margin is not crossed", () => {
    const turns: Array<[string, string]> = [];
    for (let index = 0; index < 6; index += 1) turns.push([`turn-${index}`, "y".repeat(400)]);
    const cap = 1_500;

    const first = renderTranscriptDetailed(conversation(turns), { maxTotalChars: cap });
    const second = renderTranscriptDetailed(conversation(turns, "one more small turn"), {
      maxTotalChars: cap,
      previous: first.plan,
    });

    expect(first.plan).toBeDefined();
    expect(second.plan).toBeDefined();
    expect(second.level).toBe(first.level);
    expect(second.plan!.anchorSignature).toBe(first.plan!.anchorSignature);
    expect(second.toolBlocks).toBe(first.toolBlocks);
  });

  test("a seam move must free at least 30% of the budget (Q12)", () => {
    // Text-only turns cannot be shrunk by a lower level, so the remembered seam
    // stops fitting and the margin decides whether the adjacent seam is worth
    // the cache write.
    const sized = (label: string, size: number) =>
      user((`${label} ` + "x".repeat(size)).slice(0, size));
    const prompt = (sizes: number[]) =>
      asPrompt(sizes.map((size, index) => sized(`turn-${index}`, size)));
    const cap = 1_000;

    const small = [250, 250, 250, 250, 250, 250];
    const held = renderTranscriptDetailed(prompt(small), { maxTotalChars: cap });
    expect(held.seamMoved).toBe(false);

    // One more turn overflows the remembered seam. Moving to the next seam
    // frees 250 chars (25%, the head eats part of the budget), below the 30%
    // margin, so it is skipped for the seam beyond it.
    const skipped = renderTranscriptDetailed(prompt([...small, 250]), {
      maxTotalChars: cap,
      previous: held.plan,
    });
    expect(skipped.seamMoved).toBe(true);
    expect(skipped.turnsOmitted).toBe(5);
    expect(skipped.text).toContain("turn-6");
    expect(skipped.text).not.toContain("turn-5");

    // A 350-char turn just past the seam frees 35%, so one move is taken.
    const wide = [250, 250, 250, 250, 350, 250];
    const base = renderTranscriptDetailed(prompt(wide), { maxTotalChars: cap });
    const moved = renderTranscriptDetailed(prompt([...wide, 250]), {
      maxTotalChars: cap,
      previous: base.plan,
    });
    expect(moved.seamMoved).toBe(true);
    expect(moved.turnsOmitted).toBe(4);
    expect(moved.text).toContain("turn-5");
    expect(moved.text).not.toContain("turn-4");
  });
});

describe("T1: the legacy prefix fill obeys the same contract while selectable", () => {
  test("both paths honour the cap and disclose exactly what they omit", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        for (const integrity of [true, false]) {
          useIntegrity(integrity);
          const rendered = renderTranscriptDetailed(prompt, {
            maxTotalChars: cap,
            maxToolResultChars: 150,
          });
          expect(rendered.text.length).toBeLessThanOrEqual(cap);
          expect(rendered.truncated).toBe(rendered.markers > 0);
          expect(markerLines(rendered)).toBe(rendered.markers);
        }
      }),
      { numRuns: 100 },
    );
  });

  test("the two paths disagree on which evidence survives, which is the point", () => {
    const prompt = asPrompt([
      user("start"),
      user("second question"),
      call("a"),
      result("a", "a".repeat(1_200)),
      user("third question"),
      call("b"),
      result("b", "b".repeat(1_200)),
      user("final question"),
    ]);
    useIntegrity(true);
    const plan = renderTranscriptDetailed(prompt, { maxTotalChars: 2_000 });
    useIntegrity(false);
    const legacy = renderTranscriptDetailed(prompt, { maxTotalChars: 2_000 });

    // Suffix retention keeps the newest evidence; prefix fill keeps the oldest.
    // Both must be honest about it.
    expect(plan.text).toContain("b".repeat(20));
    expect(plan.text).not.toContain("a".repeat(20));
    expect(legacy.text).toContain("a".repeat(20));
    expect(legacy.text).not.toContain("b".repeat(20));
    expect(plan.truncated).toBe(true);
    expect(legacy.truncated).toBe(true);
  });
});
