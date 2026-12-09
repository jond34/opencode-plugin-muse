import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { renderTranscriptDetailed } from "../src/transcript.js";

const text = fc.string({ maxLength: 300 });

const promptArb = fc
  .tuple(text, fc.array(fc.tuple(text, text), { maxLength: 8 }), text)
  .map(([first, pairs, last]) => {
    const messages: unknown[] = [{ role: "user", content: [{ type: "text", text: first }] }];
    pairs.forEach(([callInput, resultText], index) => {
      const id = `t${index}`;
      messages.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: id, toolName: "lookup", input: { q: callInput } }],
      });
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName: "lookup",
            output: { type: "text", value: resultText },
          },
        ],
      });
    });
    messages.push({ role: "user", content: [{ type: "text", text: last }] });
    return messages as unknown as LanguageModelV3Prompt;
  });

describe("renderTranscript invariants", () => {
  test("the rendered text never exceeds the total cap", () => {
    fc.assert(
      fc.property(promptArb, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 200,
        });
        expect(rendered.text.length).toBeLessThanOrEqual(cap);
      }),
      { numRuns: 200 },
    );
  });

  test("two renders of the same prompt are identical", () => {
    fc.assert(
      fc.property(promptArb, fc.integer({ min: 1, max: 2_000 }), (prompt, cap) => {
        const options = { maxTotalChars: cap, maxToolResultChars: 200 };
        expect(renderTranscriptDetailed(prompt, options).text).toBe(
          renderTranscriptDetailed(prompt, options).text,
        );
      }),
      { numRuns: 100 },
    );
  });

  test("truncated is true exactly when a marker was emitted", () => {
    fc.assert(
      fc.property(promptArb, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 200,
        });
        expect(rendered.truncated).toBe(rendered.markers > 0 || rendered.budgetUnachievable === true);
      }),
      { numRuns: 200 },
    );
  });

  test("output is valid UTF-8 at every clip boundary", () => {
    const bodyArb = fc
      .array(fc.constantFrom("a", "b", " ", "👩", "\u200d", "👧", "🇺", "🇸"), { maxLength: 400 })
      .map((parts) => parts.join(""));
    fc.assert(
      fc.property(bodyArb, fc.integer({ min: 0, max: 50 }), (body, limit) => {
        const prompt = [
          { role: "user", content: [{ type: "text", text: "go" }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: { q: "t1" } }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "t1",
                toolName: "lookup",
                output: { type: "text", value: body },
              },
            ],
          },
        ] as unknown as LanguageModelV3Prompt;
        const rendered = renderTranscriptDetailed(prompt, {
          maxToolResultChars: limit,
          maxTotalChars: 2_000,
        });
        expect(Buffer.from(rendered.text, "utf8").toString("utf8")).toBe(rendered.text);
      }),
      { numRuns: 300 },
    );
  });

  test("the system message is always present, whole, at any cap", () => {
    fc.assert(
      fc.property(promptArb, fc.string({ minLength: 1, maxLength: 200 }), fc.integer({ min: 0, max: 1_000 }), (prompt, system, cap) => {
        const withSystem = [{ role: "system", content: system }, ...prompt] as unknown as LanguageModelV3Prompt;
        const rendered = renderTranscriptDetailed(withSystem, {
          maxTotalChars: cap,
          maxToolResultChars: 200,
        });
        expect(rendered.text.startsWith(system)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });
});
