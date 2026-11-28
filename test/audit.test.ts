import { describe, expect, test } from "bun:test";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { audit } from "../src/audit.js";
import { renderTranscriptDetailed, type TranscriptRender } from "../src/transcript.js";

/**
 * L4a: the render's own record of what it did.
 *
 * `audit()` compares fields of one render, so these tests mutate one field at a
 * time and assert the failure names that field. An audit that cannot fail on a
 * mutated counter is a decorative function, not a check.
 *
 * The `truncated` definition is checked here too. Until L4b it is still derived
 * from markers, so a render that lost bytes without emitting a marker would
 * pass; that gap is visible in `test/framing.test.ts`'s identities and is fixed
 * by the next commit, not hidden here.
 */

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const asPrompt = (messages: unknown[]) => messages as unknown as LanguageModelV3Prompt;

/** A render that satisfies every check, so a mutation can fail exactly one. */
function clean(): TranscriptRender {
  return {
    text: "hello",
    toolBlocks: 0,
    truncated: false,
    markers: 0,
    blockMarkers: 0,
    gapMarkers: 0,
    turnsOmitted: 0,
    seamMoved: false,
    charsOmitted: 0,
    omittedBodyChars: 0,
    inputChars: 5,
    keptChars: 5,
    markerChars: 0,
    framingChars: 0,
    renderedChars: 5,
    blocksDropped: 0,
    headerRewrites: 0,
    truncationKind: "none",
    budgetUnachievable: false,
  };
}

/** A render that did lose bytes, with the marker that disclosed them. */
function lossy(): TranscriptRender {
  const marker = "[truncated: 3 chars omitted]";
  const body = "abc";
  return {
    ...clean(),
    text: `${body}\n\n${marker}`,
    truncated: true,
    markers: 1,
    blockMarkers: 1,
    charsOmitted: 3,
    omittedBodyChars: 3,
    inputChars: 6,
    keptChars: 3,
    markerChars: marker.length,
    framingChars: 2,
    renderedChars: body.length + 2 + marker.length,
    truncationKind: "block",
  };
}

describe("audit", () => {
  test("an empty render is ok", () => {
    const empty = renderTranscriptDetailed(asPrompt([]));
    expect(empty.text).toBe("");
    expect(audit(empty)).toEqual({ ok: true, failures: [] });
  });

  test("a lossless real render is ok", () => {
    const render = renderTranscriptDetailed(asPrompt([user("what is the plan")]));
    expect(render.omittedBodyChars).toBe(0);
    expect(render.truncated).toBe(false);
    expect(audit(render).ok).toBe(true);
  });

  test("a render with one mutated field fails exactly one check", () => {
    const cases: Array<[string, TranscriptRender]> = [
      ["renderedChars", { ...clean(), text: "hello!" }],
      ["renderedChars != parts", { ...clean(), framingChars: 1 }],
      ["inputChars", { ...lossy(), omittedBodyChars: 4 }],
      ["truncated", { ...lossy(), truncated: false }],
      ["markers", { ...lossy(), gapMarkers: 1 }],
      ["markers but markerChars", { ...clean(), markers: 1, blockMarkers: 1 }],
      [
        "markerChars but markers",
        { ...clean(), text: "hello!!!", renderedChars: 8, markerChars: 3 },
      ],
      ["budgetUnachievable", { ...lossy(), budgetUnachievable: true }],
    ];
    for (const [name, render] of cases) {
      const result = audit(render);
      expect({ name, ok: result.ok }).toEqual({ name, ok: false });
      expect({ name, count: result.failures.length }).toEqual({ name, count: 1 });
    }
  });

  test("failures are ordered from the most structural to the least", () => {
    const render = { ...lossy(), renderedChars: 0 };
    const { failures } = audit(render);
    expect(failures.length).toBeGreaterThan(1);
    expect(failures[0]).toContain("renderedChars 0 !== text.length");
  });

  test("a marker with no loss is not truncated", () => {
    // The pre-L4b renderer derives `truncated` from markers. A render that
    // emitted a marker but lost nothing would then claim a loss it can point
    // at; the audit refuses that, which is why the field moves to loss in L4b.
    const marker = "[truncated: 3 chars omitted]";
    const render: TranscriptRender = {
      ...clean(),
      text: `abc\n\n${marker}`,
      truncated: true,
      markers: 1,
      blockMarkers: 1,
      inputChars: 3,
      keptChars: 3,
      markerChars: marker.length,
      framingChars: 2,
      renderedChars: 3 + 2 + marker.length,
    };
    const { failures } = audit(render);
    expect(failures.length).toBe(1);
    expect(failures[0]?.startsWith("truncated true !==")).toBe(true);
  });

  test("a real render at a cap that binds satisfies every check", () => {
    const prompt = asPrompt([
      user("read it"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: { q: 1 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "lookup",
            output: { type: "text", value: "x".repeat(400) },
          },
        ],
      },
      user("and then"),
    ]);
    for (const cap of [0, 5, 10, 20, 40, 80, 200]) {
      const render = renderTranscriptDetailed(prompt, { maxTotalChars: cap });
      expect({ cap, ...audit(render) }).toEqual({ cap, ok: true, failures: [] });
    }
  });
});

/**
 * E8: the flag is the only in-band evidence that a loss had no room for a
 * marker, so the audit checks it in both directions. It does not claim the
 * model saw the loss; it claims the record names an undisclosable one.
 */
describe("E8: starved loss and budgetUnachievable", () => {
  const starved = () =>
    renderTranscriptDetailed(asPrompt([user("hello there")]), { maxTotalChars: 0 });

  test("a starved real render is ok", () => {
    const render = starved();
    expect(render).toMatchObject({
      truncated: true,
      markers: 0,
      budgetUnachievable: true,
    });
    expect(audit(render)).toEqual({ ok: true, failures: [] });
  });

  test("clearing budgetUnachievable on a starved render fails and names the loss", () => {
    const result = audit({ ...starved(), budgetUnachievable: false });
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]).toContain("budgetUnachievable");
    expect(result.failures[0]).toContain("markers 0");
    expect(result.failures[0]).toContain("fit no marker");
  });

  test("a lossless render with the flag set is still ok", () => {
    const lossless = renderTranscriptDetailed(asPrompt([user("hi")]), {
      maxTotalChars: 1_000,
    });
    expect(lossless.truncated).toBe(false);
    expect(audit({ ...lossless, budgetUnachievable: true })).toEqual({
      ok: true,
      failures: [],
    });
  });

  test("a render with a marker and the flag set still fails", () => {
    const result = audit({ ...lossy(), budgetUnachievable: true });
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]).toContain("budgetUnachievable with markers 1");
  });
});
