import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { audit } from "../src/audit.js";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  MISSING_RESULT_SENTINEL,
  renderTranscriptDetailed,
  type TranscriptRender,
} from "../src/transcript.js";

/**
 * L2b: the byte accounting.
 *
 * Three claims are pinned here, and nothing else:
 *
 * 1. `renderedChars === text.length`.
 * 2. `renderedChars === keptChars + markerChars + framingChars`.
 * 3. `inputChars === keptChars + omittedBodyChars` (no system block; the system
 *    text is content but is not a unit, so it has no source characters).
 *
 * H1 to H3 pin the cases the plan called out: an interrupted call keeps its
 * input, the system separator is framing, and a multi-unit newest turn is
 * clipped per unit instead of as one join.
 */

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const system = (text: string) => ({ role: "system", content: text });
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

const PLAIN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?(){}<>-_=+*/'".split("");
const plainText = (maxLength: number, minLength = 0) =>
  fc
    .array(fc.constantFrom(...PLAIN_ALPHABET), { minLength, maxLength })
    .map((chars) => chars.join(""));

/** Every identity this module promises, as a list of human-readable failures. */
function identities(render: TranscriptRender): string[] {
  const failures: string[] = [];
  if (render.renderedChars !== render.text.length) {
    failures.push(`rendered ${render.renderedChars} != text ${render.text.length}`);
  }
  const parts = render.keptChars + render.markerChars + render.framingChars;
  if (render.renderedChars !== parts) {
    failures.push(`rendered ${render.renderedChars} != kept+marker+framing ${parts}`);
  }
  const body = render.keptChars + render.omittedBodyChars;
  if (render.inputChars !== body) {
    failures.push(`input ${render.inputChars} != kept+omitted ${body}`);
  }
  for (const [name, value] of Object.entries({
    keptChars: render.keptChars,
    markerChars: render.markerChars,
    framingChars: render.framingChars,
    omittedBodyChars: render.omittedBodyChars,
    inputChars: render.inputChars,
    renderedChars: render.renderedChars,
  })) {
    if (!Number.isInteger(value) || value < 0) failures.push(`${name} is not a natural number: ${value}`);
  }
  if (render.markers > 0 && render.markerChars === 0) {
    failures.push(`${render.markers} markers emitted but markerChars is 0`);
  }
  return failures;
}

describe("framing accounting", () => {
  test("both identities hold over random prompts and caps", () => {
    const property = fc
      .record({
        turns: fc.array(
          fc.record({ question: plainText(120, 1), output: plainText(300) }),
          { minLength: 1, maxLength: 5 },
        ),
        cap: fc.integer({ min: 0, max: 4_000 }),
        bodyCap: fc.integer({ min: 0, max: 2_000 }),
      })
      .map(({ turns, cap, bodyCap }) => {
        const messages: unknown[] = [];
        turns.forEach((entry, index) => {
          messages.push(user(entry.question));
          messages.push(call(`c${index}`));
          messages.push(result(`c${index}`, entry.output));
        });
        const render = renderTranscriptDetailed(asPrompt(messages), {
          maxTotalChars: cap,
          maxToolResultChars: bodyCap,
        });
        return { render, cap };
      });

    fc.assert(
      fc.property(property, ({ render }) => {
        expect(identities(render)).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });

  test("a mutated counter is caught, so the identity is not vacuous", () => {
    const prompt = asPrompt([
      user("question"),
      call("c0"),
      result("c0", "x".repeat(900)),
      user("next"),
    ]);
    const render = renderTranscriptDetailed(prompt, { maxTotalChars: 400 });
    expect(identities(render)).toEqual([]);

    const mutated: TranscriptRender[] = [
      { ...render, keptChars: render.keptChars + 1 },
      { ...render, markerChars: render.markerChars + 1 },
      { ...render, framingChars: render.framingChars + 1 },
      { ...render, renderedChars: render.renderedChars + 1 },
      { ...render, omittedBodyChars: render.omittedBodyChars + 1 },
      { ...render, inputChars: render.inputChars + 1 },
    ];
    for (const candidate of mutated) {
      expect(identities(candidate).length).toBeGreaterThan(0);
    }
  });

  test("H1: an interrupted call keeps its input and puts the sentinel in framing", () => {
    const input = `a path and an argument: ${"z".repeat(360)}`;
    const render = renderTranscriptDetailed(asPrompt([user("go"), call("c0", input)]));

    expect(render.text).toContain(MISSING_RESULT_SENTINEL);
    expect(render.text).toContain(input.slice(0, 40));
    expect(render.text).not.toContain("[TOOL_OUTPUT");
    // The input is source content, so it must land in `kept`, not in framing.
    expect(render.keptChars).toBeGreaterThanOrEqual(input.length);
    // A missing result is a state, not a loss: no marker, not truncated.
    expect(render.markers).toBe(0);
    expect(render.omittedBodyChars).toBe(0);
    expect(render.truncated).toBe(false);
    // The sentinel itself is adapter text.
    const sentinelOnly = renderTranscriptDetailed(asPrompt([user("go"), call("c0", "short")]));
    expect(sentinelOnly.renderedChars - sentinelOnly.keptChars).toBeGreaterThanOrEqual(
      MISSING_RESULT_SENTINEL.length,
    );
    expect(identities(render)).toEqual([]);
  });

  test("H2: the system block is content and its separator is framing", () => {
    const systemText = "s".repeat(500);
    const body = [user("q"), call("c0"), result("c0", "y".repeat(200))];
    const withSystem = renderTranscriptDetailed(asPrompt([system(systemText), ...body]));
    const without = renderTranscriptDetailed(asPrompt(body));

    expect(withSystem.text.startsWith(systemText)).toBe(true);
    expect(identities(withSystem)).toEqual([]);
    // Exactly the two separator characters are added to framing; the system
    // text itself is kept content.
    expect(withSystem.framingChars - without.framingChars).toBe(2);
    expect(withSystem.keptChars - without.keptChars).toBe(systemText.length);
  });

  test("H2b: a system-only prompt has no separator to frame", () => {
    // The E11 constant-width survivor: adding 2 unconditionally passes every
    // multi-message fixture, because only a prompt with no body reaches the
    // zero-separator branch.
    const render = renderTranscriptDetailed(asPrompt([system("hello")]), {
      maxTotalChars: 10,
    });
    expect(render.text).toBe("hello");
    expect(render.framingChars).toBe(0);
    expect(render.renderedChars).toBe(5);
    expect(identities(render)).toEqual([]);
    expect(audit(render)).toEqual({ ok: true, failures: [] });
  });

  test("H4: multibyte content is counted in code units and keeps every identity", () => {
    // The E11 seed S3 class: a UTF-8 byte count in a framing counter passes
    // ASCII fixtures and the lone-surrogate validity test. The fixture keeps
    // multibyte tool text inside a clipped block, so the block's own framing
    // counter is the one that would diverge.
    const render = renderTranscriptDetailed(
      asPrompt([user("see the log"), call("c1", "😀"), result("c1", "😀".repeat(100))]),
      { maxTotalChars: 2_000, maxToolResultChars: 40 },
    );
    expect(render.markers).toBeGreaterThan(0);
    expect(new TextEncoder().encode(render.text).length).toBeGreaterThan(render.text.length);
    expect(render.renderedChars).toBe(render.text.length);
    expect(identities(render)).toEqual([]);
    expect(audit(render).ok).toBe(true);
  });

  test("L4a: markerChars is the emitted marker's length, not a multiple", () => {
    // E11 seed S2 doubled `markerChars` and the marker-count tests still
    // passed, because they counted markers rather than marker characters.
    const render = renderTranscriptDetailed(
      asPrompt([user("q"), call("c2"), result("c2", "z".repeat(400))]),
      { maxToolResultChars: 80 },
    );
    const markerLine = render.text.split("\n").find((line) => line.startsWith("[truncated"));
    if (markerLine === undefined) throw new Error("no marker line");
    expect(render.text).toContain(markerLine);
    expect(render.markerChars).toBe(markerLine.length);
    expect(identities(render)).toEqual([]);
  });

  test("H3: a multi-unit newest turn is clipped per unit, not as one join", () => {
    const prompt = asPrompt([
      user("q"),
      assistant("A".repeat(600)),
      assistant("B".repeat(600)),
    ]);
    const render = renderTranscriptDetailed(prompt, { maxTotalChars: 500 });

    expect(render.text.length).toBeLessThanOrEqual(500);
    // Both units keep some room: a join-then-clip would have kept only `A`.
    expect(render.text).toContain("A");
    expect(render.text).toContain("B");
    expect(identities(render)).toEqual([]);
  });
});
