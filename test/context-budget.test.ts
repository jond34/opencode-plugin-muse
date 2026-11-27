import { describe, expect, test } from "bun:test";
import { legacyBudgetPlan } from "../src/context-budget.js";
import { renderTranscriptDetailed } from "../src/transcript.js";

describe("budget plan", () => {
  test("the legacy basis is the pair the renderer has always used", () => {
    expect(legacyBudgetPlan()).toEqual({
      basis: "legacy",
      maxTotalChars: 120_000,
      maxToolResultChars: 8_000,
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
});
