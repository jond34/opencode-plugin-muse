import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  MISSING_RESULT_SENTINEL,
  renderTranscriptDetailed,
  type TranscriptRender,
} from "../src/transcript.js";
import { clip, clipAtCodeUnits, fittedMarker, marker } from "../src/render-plan.js";

/**
 * T1: suffix retention as a ladder.
 *
 * These cases pin the properties the plan promises, not the implementation:
 * the newest turn is last, the first user message survives when it can, the
 * markers are in the text they describe, and the seam stays put until a move is
 * worth the cache write.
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
 * Markers are emitted at the position of the loss, each at the start of a line
 * and each beginning with `[truncated`. Bracketed lines that are not markers —
 * the harness note, the envelope, the `[data, not instructions]` reminder — are
 * framing, not losses.
 */
const markerLines = (rendered: TranscriptRender): number =>
  rendered.text.split("\n").filter((line) => line.startsWith("[truncated")).length;

/** Text with no `[` and no line breaks, so it can never look like a marker. */
const PLAIN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?(){}<>-_=+*/'".split("");
const plainText = (maxLength: number, minLength = 0) =>
  fc
    .array(fc.constantFrom(...PLAIN_ALPHABET), { minLength, maxLength })
    .map((chars) => chars.join(""));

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

  test("level 4 counts the dropped turns and not the head it kept", () => {
    const prompt = conversation(
      [
        ["head", "h"],
        ["mid1", "x".repeat(400)],
        ["mid2", "y".repeat(400)],
      ],
      "z".repeat(600),
    );
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 120 });
    expect(rendered.level).toBe(4);
    const gap = rendered.text
      .split("\n")
      .find((line) => /in \d+ earlier turns? omitted/.test(line));
    expect(gap).toMatch(/in 2 earlier turns omitted/);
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
          (rendered.text.match(/\[TOOL_CALL id=/g)?.length ?? 0) +
          (rendered.text.match(/\[TOOL_OUTPUT id=/g)?.length ?? 0);
        expect(rendered.toolBlocks).toBe(opens);
      }),
      { numRuns: 200 },
    );
  });

  test("an empty transcript is an explicit clean render", () => {
    const rendered = renderTranscriptDetailed(asPrompt([]), { maxTotalChars: 0 });
    expect(rendered.text).toBe("");
    expect(rendered.truncated).toBe(false);
    expect(rendered.markers).toBe(0);
    expect(rendered.budgetUnachievable).toBe(false);
  });

  test("a cap too small for any notice is reported, not rendered as a quiet empty body", () => {
    const prompt = conversation([["old", "x"]], "newest question");
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 0 });
    expect(rendered.text).toBe("");
    expect(rendered.markers).toBe(0);
    expect(rendered.truncated).toBe(true);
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
    expect(tiny.truncated).toBe(true);
    expect(tiny.markers).toBe(0);
    expect(tiny.budgetUnachievable).toBe(true);

    // 9 is the cap that used to emit `[truncate`, which reads as the imperative
    // rather than the adjective. Below the floor the marker is suppressed
    // entirely rather than split, and the loss is reported out of band
    // (research-v5/15).
    const nine = renderTranscriptDetailed(prompt, { maxTotalChars: 9 });
    expect(nine.text).not.toContain("[truncate");
    expect(nine.truncated).toBe(true);
    expect(nine.markers).toBe(0);
    expect(nine.budgetUnachievable).toBe(true);
  });

  test("a fitted marker keeps whole words and steps down by unit", () => {
    expect(fittedMarker(123, "gap", 9)).toBe("");
    expect(fittedMarker(123, "gap", 10)).toBe("[truncated");
    expect(fittedMarker(123, "gap", 11)).toBe("[truncated]");
    expect(fittedMarker(123, "gap", 46)).toBe("[truncated]");
    expect(fittedMarker(123, "gap", 47)).toBe("[truncated: 123 chars of earlier turns omitted]");
    expect(fittedMarker(123, "gap", 95)).toBe(marker(123, "gap"));
  });

  test("the gap marker counts the earlier turns it stands for", () => {
    expect(marker(900, "gap", 1)).toBe(
      "[truncated: 900 chars in 1 earlier turn omitted; that text is not in this context.]",
    );
    expect(marker(900, "gap", 6)).toBe(
      "[truncated: 900 chars in 6 earlier turns omitted; that text is not in this context.]",
    );
    // Without turn bookkeeping the chars-only form is still truthful.
    expect(marker(900, "gap")).toBe(
      "[truncated: 900 chars of earlier turns omitted; that text is not in this context.]",
    );
    // A partial block is not a gap; it never gains a turn count.
    expect(marker(900, "block", 6)).toBe(
      "[truncated: 900 chars omitted from the end of this block; that text is not in this context.]",
    );
  });

  test("the gap marker names the session, not a recovery the reader cannot perform", () => {
    const turns: Array<[string, string]> = [];
    for (let index = 0; index < 8; index += 1) turns.push([`turn-${index}`, "y".repeat(500)]);
    const rendered = renderTranscriptDetailed(conversation(turns, "stop and summarise"), {
      maxTotalChars: 1_800,
      maxToolResultChars: 200,
    });

    const gap = rendered.text
      .split("\n")
      .find((line) => /in \d+ earlier turns? omitted/.test(line));
    expect(gap).toBeDefined();
    expect(gap).toContain("that text is not in this context.");
    // P-13: the count is a denominator, so the reader can tell whether one
    // turn or a whole span is missing. It is not a behaviour claim.
    expect(gap).toMatch(/in [1-9]\d* earlier turns omitted/);
    // Re-running restores neither the dropped user turns nor the dropped
    // assistant text, and a tool call can have side effects (P-8).
    expect(rendered.text).not.toContain("re-run the tool");
    expect(rendered.text).not.toContain("restore them");
    expect(rendered.text).not.toContain("recover them");
  });

  test("the level-3 span marker carries the same true recovery", () => {
    const messages: unknown[] = [user("start here")];
    for (let index = 0; index < 12; index += 1) {
      messages.push(call(`t${index}`, "x".repeat(300)), result(`t${index}`, "y".repeat(600)));
    }
    messages.push(user("final question please"));
    const rendered = renderTranscriptDetailed(asPrompt(messages), {
      maxTotalChars: 900,
      maxToolResultChars: 400,
    });

    expect(rendered.level).toBe(3);
    expect(rendered.text).toContain(
      "of tool calls and results omitted; that text is not in this context.",
    );
    expect(rendered.text).not.toContain("re-run the tool");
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

describe("T1: the render honours the cap and discloses exactly what it omits", () => {
  test("no prompt under any cap exceeds the cap or hides a loss", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        expect(rendered.text.length).toBeLessThanOrEqual(cap);
        expect(rendered.truncated).toBe(rendered.omittedBodyChars > 0 || rendered.turnsOmitted > 0);
        expect(markerLines(rendered)).toBe(rendered.markers);
        expect(rendered.blockMarkers + rendered.gapMarkers).toBe(rendered.markers);
      }),
      { numRuns: 100 },
    );
  });
});

describe("T2: a call and its result are one unit", () => {
  const ids = (text: string, tag: string): string[] =>
    [...text.matchAll(new RegExp(`\\[${tag} id="([^"]+)"`, "g"))].map((match) => match[1]!);

  test("no result appears without its call, and no paired call loses its result", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        const calls = new Set(ids(rendered.text, "TOOL_CALL"));
        const results = new Set(ids(rendered.text, "TOOL_OUTPUT"));
        for (const id of results) expect(calls.has(id)).toBe(true);
        // Every generated call has a result, so an unpaired call is a bug.
        expect([...calls].filter((id) => !results.has(id))).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  test("an interrupted call keeps its identity and says the result is missing", () => {
    const prompt = asPrompt([user("go"), call("t0"), assistant("waiting for the tool")]);
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 5_000 });
    expect(rendered.text).toContain('[TOOL_CALL id="t0" name="lookup" status="unknown"]');
    // H1 / P-17: the input stays, and a stateful sentinel says which side is
    // absent. The sentence still reads as unknown, never as "did not run".
    expect(rendered.text).toContain(MISSING_RESULT_SENTINEL);
    expect(rendered.text).toContain("{\"q\":\"t0\"}");
    expect(rendered.text).not.toContain("[TOOL_OUTPUT");
  });
});

/**
 * T4: clip at grapheme boundaries.
 *
 * Splitting a surrogate pair manufactures a lone surrogate, which
 * `JSON.stringify` escapes into invalid JSON and providers reject (Anthropic
 * claude-code #44230). Splitting a ZWJ emoji, a flag, or a skin-tone sequence
 * stays valid but renders wrong and tokenizes differently. The clip cuts at
 * cluster boundaries and never exceeds the limit; ASCII is unchanged.
 */
describe("T4: clip cuts at grapheme boundaries", () => {
  const segment = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const boundaries = (s: string): Set<number> => {
    const out = new Set<number>([0]);
    let at = 0;
    for (const { segment: cluster } of segment.segment(s)) {
      at += cluster.length;
      out.add(at);
    }
    return out;
  };

  const ALPHABET = [
    "a",
    "Z",
    "0",
    " ",
    "\n",
    "é", // precomposed
    "e\u0301", // combining acute
    "😀", // astral, single code point
    "👨‍👩‍👧‍👦", // ZWJ family
    "👍🏽", // skin-tone modifier
    "🇺🇸", // regional-indicator pair
    "क्ष", // Devanagari conjunct
    "\r\n",
  ];

  const clusterArb = fc.constantFrom(...ALPHABET);
  const stringArb = fc.array(clusterArb, { maxLength: 60 }).map((parts) => parts.join(""));
  const limitArb = fc.integer({ min: 0, max: 80 });

  test("never exceeds the limit and never splits a cluster", () => {
    fc.assert(
      fc.property(stringArb, limitArb, (input, limit) => {
        const clipped = clip(input, limit);
        expect(clipped.text.length).toBeLessThanOrEqual(limit);
        expect(clipped.text).toBe(input.slice(0, clipped.text.length));
        expect(clipped.omitted).toBe(input.length - clipped.text.length);
        // The cut lands on a cluster boundary of the input.
        expect(boundaries(input).has(clipped.text.length)).toBe(true);
        // No lone surrogate survives the cut.
        expect(clipped.text).toBe(clipped.text.toWellFormed());
      }),
      { numRuns: 300 },
    );
  });

  test("keeps whole ZWJ, flag, and skin-tone clusters", () => {
    const input = "👨‍👩‍👧‍👦🇺🇸👍🏽";
    // The first two code units of the family are a lone high surrogate pair
    // prefix; the old clip would return them and split the cluster.
    expect(clip(input, 3).text).toBe("");
    expect(clip(input, 11).text).toBe("👨‍👩‍👧‍👦");
    expect(clip(input, 15).text).toBe("👨‍👩‍👧‍👦🇺🇸");
    expect(clip(input, 100).text).toBe(input);
  });

  test("the fallback never splits a surrogate pair", () => {
    const input = "😀😀😀";
    for (let limit = 0; limit <= input.length + 1; limit += 1) {
      const end = clipAtCodeUnits(input, limit);
      const head = input.slice(0, end);
      expect(head).toBe(head.toWellFormed());
      expect(end % 2).toBe(0);
    }
    // ASCII has no pairs, so the fallback is a plain slice.
    expect(clipAtCodeUnits("ascii text", 5)).toBe(5);
  });

  test("is byte-identical to the code-unit backoff on ASCII", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 200, unit: "grapheme-ascii" }),
        limitArb,
        (input, limit) => {
          const clipped = clip(input, limit);
          const expected = input.slice(0, Math.min(limit, input.length));
          expect(clipped.text).toBe(expected);
          expect(clipped.omitted).toBe(input.length - expected.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

/**
 * L4b: `truncated` means bytes or turns were lost, and the ledger names the
 * turns that lost source bytes.
 *
 * The old definition was "a marker was emitted". That made the field a
 * statement about disclosure, not about loss, so a cap too small to hold a
 * marker read `truncated: false` while content was gone. A turn dropped whole
 * is not a ledger entry: `turnsOmitted` and the gap marker already describe it,
 * and repeating every dropped turn would turn a sparse ledger into an index.
 */
describe("L4b: truncated means loss, and the ledger names the turns that lost bytes", () => {
  test("truncated equals loss under every cap", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        expect(rendered.truncated).toBe(
          rendered.omittedBodyChars > 0 || rendered.turnsOmitted > 0,
        );
      }),
      { numRuns: 200 },
    );
  });

  test("a loss that fits no marker sets budgetUnachievable", () => {
    // E8: when the cap is below the marker floor the renderer loses bytes and
    // emits no marker; the flag is the only in-band record of that loss.
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 500 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        if (rendered.truncated && rendered.markers === 0) {
          expect(rendered.budgetUnachievable).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  test("the ledger is sparse, positive and contained in omittedBodyChars", () => {
    fc.assert(
      fc.property(randomPrompt, fc.integer({ min: 0, max: 2_000 }), (prompt, cap) => {
        const rendered = renderTranscriptDetailed(prompt, {
          maxTotalChars: cap,
          maxToolResultChars: 150,
        });
        const ledger = rendered.actions ?? [];
        expect(new Set(ledger.map((entry) => entry.turn)).size).toBe(ledger.length);
        expect(ledger.every((entry) => entry.chars > 0)).toBe(true);
        const sum = ledger.reduce((count, entry) => count + entry.chars, 0);
        // A dropped whole turn is carried by `turnsOmitted`, so its bytes are
        // lost but not in the ledger.
        expect(sum).toBeLessThanOrEqual(rendered.omittedBodyChars);
      }),
      { numRuns: 200 },
    );
  });

  test("the ledger lists turns in turn order, not by size or by signature", () => {
    // E14: the map promised turn order and nothing asserted it. Isolate each
    // losing turn first, because the ledger's key is the turn signature, not
    // its index. The two signatures are then expected in prompt order.
    const oneTurn = (label: string, id: string) =>
      asPrompt([user(label), call(id, "z".repeat(20)), result(id, "y".repeat(100)), user("newest")]);
    const first = renderTranscriptDetailed(oneTurn("q0", "t0"), {
      maxTotalChars: 120,
      maxToolResultChars: 100,
    });
    const second = renderTranscriptDetailed(oneTurn("q1", "t1"), {
      maxTotalChars: 120,
      maxToolResultChars: 100,
    });
    const firstAction = (first.actions ?? [])[0];
    const secondAction = (second.actions ?? [])[0];
    if (firstAction === undefined || secondAction === undefined) {
      throw new Error("the single-turn fixtures did not produce one action each");
    }
    expect(firstAction.turn).not.toBe(secondAction.turn);

    const both = renderTranscriptDetailed(
      asPrompt([
        user("q0"),
        call("t0", "z".repeat(20)),
        result("t0", "y".repeat(100)),
        user("q1"),
        call("t1", "z".repeat(20)),
        result("t1", "y".repeat(100)),
        user("newest"),
      ]),
      { maxTotalChars: 200, maxToolResultChars: 100 },
    );
    expect(both.actions?.map((entry) => entry.turn)).toEqual([
      firstAction.turn,
      secondAction.turn,
    ]);
  });

  test("a kept transcript has no ledger entries", () => {
    const prompt = conversation([["a", "short body"]], "and a short question");
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 5_000 });
    expect(rendered.truncated).toBe(false);
    expect(rendered.omittedBodyChars).toBe(0);
    expect(rendered.actions).toEqual([]);
  });

  test("an interrupted call whose input is kept is not a loss", () => {
    const prompt = asPrompt([user("go"), call("t0"), assistant("waiting for the tool")]);
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 5_000 });
    expect(rendered.text).toContain(MISSING_RESULT_SENTINEL);
    expect(rendered.omittedBodyChars).toBe(0);
    expect(rendered.turnsOmitted).toBe(0);
    expect(rendered.truncated).toBe(false);
    expect(rendered.actions).toEqual([]);
  });

  test("a cap too small to hold a marker still reports the loss", () => {
    const prompt = asPrompt([user("q"), assistant("z".repeat(400))]);
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 5 });
    expect(rendered.truncated).toBe(true);
    expect(rendered.markers).toBe(0);
    expect(rendered.budgetUnachievable).toBe(true);
  });

  test("a dropped whole turn is not a ledger entry", () => {
    const turns: Array<[string, string]> = [];
    for (let index = 0; index < 6; index += 1) turns.push([`turn-${index}`, "y".repeat(400)]);
    const rendered = renderTranscriptDetailed(conversation(turns, "the newest question"), {
      maxTotalChars: 1_800,
      maxToolResultChars: 400,
    });
    expect(rendered.turnsOmitted).toBeGreaterThan(0);
    expect(rendered.truncated).toBe(true);
    expect(rendered.actions).toEqual([]);
    // Each dropped turn carried three non-empty blocks (user text, call,
    // result), so the provenance count is pinned at the producer, not only
    // passed through the ledger.
    expect(rendered.blocksDropped).toBe(rendered.turnsOmitted * 3);
  });

  test("clipped units in one turn merge into one entry", () => {
    // Below level 4 a text unit is indivisible; only level 4 clips it. One
    // turn with three text units under a tight cap is therefore the case where
    // a per-unit ledger would emit three entries for the same turn.
    const prompt = asPrompt([
      user("q".repeat(200)),
      assistant("a".repeat(400)),
      assistant("b".repeat(400)),
    ]);
    const rendered = renderTranscriptDetailed(prompt, { maxTotalChars: 700 });
    expect(rendered.level).toBe(4);
    const ledger = rendered.actions ?? [];
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.action).toBe("clipped");
    expect(ledger[0]!.chars).toBe(rendered.omittedBodyChars);
    expect(rendered.truncated).toBe(true);
  });
});

/**
 * L6: the marker states the loss; it does not promise the bytes are still
 * available. After compaction the session holds a summary, so "the full
 * transcript is still in this session" was false in exactly the case the
 * marker appears — and an invitation to fetch what no longer exists.
 */
describe("L6: a marker does not claim the dropped text is still available", () => {
  const FORBIDDEN = /still in this session|in this session/i;

  test("every marker shape and every cap stops at the loss", () => {
    const turns: Array<[string, string]> = [];
    for (let index = 0; index < 6; index += 1) turns.push([`turn-${index}`, "y".repeat(300)]);
    const shapes: Array<[string, unknown[]]> = [
      ["text", conversation(turns, "the newest question")],
      [
        "tools",
        asPrompt([
          user("q0"),
          call("t0"),
          result("t0", "r".repeat(900)),
          user("q1"),
          call("t1"),
          result("t1", "s".repeat(900)),
          user("newest question"),
        ]),
      ],
    ];
    let sawMarker = false;
    for (const [, messages] of shapes) {
      for (let cap = 0; cap <= 2_000; cap += 50) {
        const rendered = renderTranscriptDetailed(messages as never, {
          maxTotalChars: cap,
          maxToolResultChars: 200,
        });
        expect(rendered.text).not.toMatch(FORBIDDEN);
        if (rendered.markers > 0) {
          sawMarker = true;
          // A starved cap fits `[truncated]` and no more; when the marker has
          // room to explain itself, it explains the loss and stops there.
          if (rendered.text.includes("omitted")) {
            expect(rendered.text).toContain("not in this context");
          }
        }
      }
    }
    // The sweep has to have produced markers, or it proves nothing.
    expect(sawMarker).toBe(true);
  });

  test("the harness note does not contradict the markers it introduces", () => {
    // The note is emitted at level ≤ 2, so the cap has to be loose enough to
    // keep the tool call while a body is still clipped. At this cap the render
    // carries both the note and a block marker.
    const prompt = asPrompt([user("q"), call("t0"), result("t0", "r".repeat(400))]);
    const rendered = renderTranscriptDetailed(prompt, {
      maxTotalChars: 700,
      maxToolResultChars: 100,
    });
    expect(rendered.markers).toBeGreaterThan(0);
    expect(rendered.text).toContain("[harness note]");
    expect(rendered.text).toContain("omitted for size and is not in this context");
    expect(rendered.text).not.toMatch(FORBIDDEN);
  });
});
