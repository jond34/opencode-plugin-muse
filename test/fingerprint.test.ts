import { describe, expect, test } from "bun:test";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  fingerprintCompactionOutput,
  fingerprintTranscript,
  findCompactionFingerprint,
  firstDivergence,
  promptContainsCompactionFingerprint,
  reconcileTranscript,
  seedIdentity,
  sha256,
  stableStringify,
} from "../src/fingerprint.js";
import { renderTranscriptDetailed } from "../src/transcript.js";

const asPrompt = (messages: unknown[]): LanguageModelV3Prompt =>
  messages as unknown as LanguageModelV3Prompt;

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });

describe("fingerprintTranscript", () => {
  test("ignores system text but covers tool calls and results", () => {
    const prompt = asPrompt([
      { role: "system", content: "system prompt" },
      user("hello"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "lookup", output: { type: "text", value: "ok" } }] },
    ]);
    expect(fingerprintTranscript(prompt)).toHaveLength(3);
  });

  test("includes visible file parts", () => {
    const one = asPrompt([
      { role: "user", content: [{ type: "file", mediaType: "image/png", data: "aaa" }] },
    ]);
    const two = asPrompt([
      { role: "user", content: [{ type: "file", mediaType: "image/png", data: "bbb" }] },
    ]);
    expect(fingerprintTranscript(one)).not.toEqual(fingerprintTranscript(two));
  });
});

describe("findCompactionFingerprint", () => {
  const digest = "Conversation digest (opencode-owned history):\n\nUser: one";
  const fingerprint = fingerprintCompactionOutput(digest);

  test("returns the index of the digest message", () => {
    const prompt = asPrompt([
      { role: "system", content: "sys" },
      user("old"),
      user(digest),
      user("new"),
    ]);
    expect(findCompactionFingerprint(prompt, [fingerprint])).toBe(2);
  });

  test("returns -1 when the digest is absent or no fingerprints are known", () => {
    expect(findCompactionFingerprint(asPrompt([user("new")]), [fingerprint])).toBe(-1);
    expect(findCompactionFingerprint(asPrompt([user(digest)]), [])).toBe(-1);
  });

  test("matches a whole string body rather than its characters", () => {
    const prompt = asPrompt([{ role: "user", content: digest }]);
    expect(findCompactionFingerprint(prompt, [fingerprint])).toBe(0);
  });
});

describe("reconcileTranscript", () => {
  test("a previous chain that prefixes the current one is the same session", () => {
    const previous = asPrompt([user("one"), assistant("two")]);
    const current = asPrompt([user("one"), assistant("two"), user("three")]);
    const previousPrints = fingerprintTranscript(previous);
    const currentPrints = fingerprintTranscript(current);
    expect(reconcileTranscript(previousPrints, currentPrints, [], current)).toBe("same");
  });

  test("an equal-length rewrite is still a divergence", () => {
    const previous = asPrompt([user("one")]);
    const current = asPrompt([user("different")]);
    expect(
      reconcileTranscript(fingerprintTranscript(previous), fingerprintTranscript(current), [], current),
    ).toBe("diverged");
  });

  test("a recorded compaction digest is named, not treated as a rewrite", () => {
    const digest = "Conversation digest (opencode-owned history):\n\nUser: one";
    const current = asPrompt([user(digest), assistant("two")]);
    const fingerprint = fingerprintCompactionOutput(digest);
    expect(promptContainsCompactionFingerprint(current, fingerprint)).toBe(true);
    expect(
      reconcileTranscript(fingerprintTranscript(asPrompt([user("one")])), fingerprintTranscript(current), [fingerprint], current),
    ).toBe("compacted");
  });

  test("an empty history matches any prompt", () => {
    const current = asPrompt([user("one")]);
    expect(reconcileTranscript([], fingerprintTranscript(current), [], current)).toBe("same");
  });

  test("a changed tool output is a divergence even when the text is identical", () => {
    const before = asPrompt([
      user("look it up"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: { q: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "lookup", output: { type: "text", value: "one" } }] },
    ]);
    const after = asPrompt([
      user("look it up"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: { q: 1 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "lookup", output: { type: "text", value: "two" } }] },
    ]);
    expect(
      reconcileTranscript(fingerprintTranscript(before), fingerprintTranscript(after), [], after),
    ).toBe("diverged");
  });

  test("a different call id is a divergence", () => {
    const before = asPrompt([
      user("look it up"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: {} }] },
    ]);
    const after = asPrompt([
      user("look it up"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t2", toolName: "lookup", input: {} }] },
    ]);
    expect(
      reconcileTranscript(fingerprintTranscript(before), fingerprintTranscript(after), [], after),
    ).toBe("diverged");
  });

  test("an unchanged tool transcript is the same session", () => {
    const prompt = asPrompt([
      user("look it up"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "lookup", output: { type: "text", value: "one" } }] },
      user("next"),
    ]);
    const prints = fingerprintTranscript(prompt);
    expect(reconcileTranscript(prints, prints, [], prompt)).toBe("same");
  });
});

/**
 * T5: the seed identity is the bytes sent, not the ids.
 *
 * A provider's cache matches a rendered prefix byte-for-byte (Anthropic) or
 * after rendering (OpenAI). A chain of ids/status can be identical while the
 * bytes differ, so the reseed identity is one hash over the rendered body,
 * length-framed, with the prefix-affecting settings folded in.
 */
describe("seedIdentity", () => {
  test("is stable for the same bytes and changes on one whitespace byte", () => {
    const base = { rendered: "user: hi\ntool: 42", model: "muse-ember-1.0" };
    const again = { rendered: "user: hi\ntool: 42", model: "muse-ember-1.0" };
    expect(seedIdentity(base)).toBe(seedIdentity(again));
    expect(seedIdentity({ ...base, rendered: `${base.rendered} ` })).not.toBe(seedIdentity(base));
    // `trim()` would hide exactly this difference.
    expect(seedIdentity({ ...base, rendered: `  ${base.rendered}` })).not.toBe(seedIdentity(base));
  });

  test("length-frames the fields, so a boundary cannot be forged", () => {
    expect(seedIdentity({ rendered: "ab", model: "c" })).not.toBe(
      seedIdentity({ rendered: "b", model: "ac" }),
    );
    expect(
      seedIdentity({ rendered: "x", model: "m", settings: { a: "bc" } }),
    ).not.toBe(seedIdentity({ rendered: "x", model: "m", settings: { ab: "c" } }));
  });

  test("covers settings and is insensitive to their key order", () => {
    const one = seedIdentity({
      rendered: "body",
      model: "m",
      settings: { effort: "high", toolChoice: "auto", tools: "abc" },
    });
    const reordered = seedIdentity({
      rendered: "body",
      model: "m",
      settings: { tools: "abc", toolChoice: "auto", effort: "high" },
    });
    expect(one).toBe(reordered);
    expect(
      seedIdentity({ rendered: "body", model: "m", settings: { effort: "low", toolChoice: "auto", tools: "abc" } }),
    ).not.toBe(one);
  });

  test("covers image bytes, not just their count", () => {
    const first = seedIdentity({
      rendered: "look",
      model: "m",
      images: [{ mediaType: "image/png", data: "AAAA" }],
    });
    const second = seedIdentity({
      rendered: "look",
      model: "m",
      images: [{ mediaType: "image/png", data: "BBBB" }],
    });
    expect(first).not.toBe(second);
  });

  test("stableStringify sorts keys at every depth and keeps array order", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    expect(stableStringify([2, 1])).toBe("[2,1]");
  });
});

describe("reconciliation covers swapped tool bodies", () => {
  test("two results exchanged under stable ids is a divergence", () => {
    const before = asPrompt([
      user("compare"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "lookup", input: {} }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "b", toolName: "lookup", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "lookup", output: { type: "text", value: "one" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "b", toolName: "lookup", output: { type: "text", value: "two" } }] },
    ]);
    const after = asPrompt([
      user("compare"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "lookup", input: {} }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "b", toolName: "lookup", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "lookup", output: { type: "text", value: "two" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "b", toolName: "lookup", output: { type: "text", value: "one" } }] },
    ]);
    expect(
      reconcileTranscript(fingerprintTranscript(before), fingerprintTranscript(after), [], after),
    ).toBe("diverged");
  });
});

describe("firstDivergence localizes a rewrite", () => {
  test("names the first changed position, not the last", () => {
    expect(firstDivergence(["a", "b", "c"], ["a", "X", "Y"])).toBe(1);
  });

  test("a prefix has no divergence", () => {
    expect(firstDivergence(["a", "b"], ["a", "b", "c"])).toBe(-1);
    expect(firstDivergence([], ["a"])).toBe(-1);
  });

  test("a rewind diverges where the shorter chain ends", () => {
    expect(firstDivergence(["a", "b", "c"], ["a"])).toBe(1);
    expect(firstDivergence(["a"], [])).toBe(0);
  });

  test("identical chains have none", () => {
    expect(firstDivergence(["a"], ["a"])).toBe(-1);
  });
});

/**
 * B4: a duplicate tool id is only a duplicate when its content matches.
 *
 * The renderer (`buildTurns` in `transcript.ts`) drops an identical repeat and
 * keeps a divergent one under `id~2`, `id~3`, … with a note, so the reader still
 * sees both bodies. The chain has to do the same: otherwise two prompts that
 * differ only in a duplicate's body reconcile as "same" and the delta leaves
 * the native session holding the old content.
 */
const call = (id: string, input: unknown) => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "lookup", input }],
});
const result = (id: string, value: string) => ({
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: id, toolName: "lookup", output: { type: "text", value } },
  ],
});

describe("divergent duplicate tool ids change the chain", () => {
  const duplicateResult = (second: string) =>
    asPrompt([user("compare"), call("t1", { q: 1 }), result("t1", "one"), call("t1", { q: 1 }), result("t1", second)]);

  test("a divergent duplicate result diverges at its position", () => {
    const before = fingerprintTranscript(duplicateResult("two"));
    const after = fingerprintTranscript(duplicateResult("three"));
    expect(before).not.toEqual(after);
    expect(firstDivergence(before, after)).toBeGreaterThanOrEqual(0);
    expect(reconcileTranscript(before, after, [], duplicateResult("three"))).toBe("diverged");
  });

  test("a divergent duplicate call diverges at its position", () => {
    const build = (secondInput: number) =>
      asPrompt([user("compare"), call("t1", { q: 1 }), result("t1", "one"), call("t1", { q: secondInput }), result("t1", "one")]);
    const before = fingerprintTranscript(build(2));
    const after = fingerprintTranscript(build(3));
    expect(before).not.toEqual(after);
    expect(firstDivergence(before, after)).toBeGreaterThanOrEqual(0);
    expect(reconcileTranscript(before, after, [], build(3))).toBe("diverged");
  });

  test("an identical duplicate result is still deduped", () => {
    const once = asPrompt([user("compare"), call("t1", { q: 1 }), result("t1", "one")]);
    const twice = asPrompt([user("compare"), call("t1", { q: 1 }), result("t1", "one"), call("t1", { q: 1 }), result("t1", "one")]);
    const single = fingerprintTranscript(once);
    const repeated = fingerprintTranscript(twice);
    expect(repeated).toEqual(single);
    expect(reconcileTranscript(single, repeated, [], twice)).toBe("same");
  });

  test("an identical duplicate call is still deduped", () => {
    const once = asPrompt([user("compare"), call("t1", { q: 1 })]);
    const twice = asPrompt([user("compare"), call("t1", { q: 1 }), call("t1", { q: 1 })]);
    const single = fingerprintTranscript(once);
    const repeated = fingerprintTranscript(twice);
    expect(repeated).toEqual(single);
    expect(reconcileTranscript(single, repeated, [], twice)).toBe("same");
  });

  test("three divergent occurrences alias deterministically as t1, t1~2, t1~3", () => {
    const build = () =>
      asPrompt([
        user("compare"),
        call("t1", { q: 1 }),
        result("t1", "one"),
        call("t1", { q: 2 }),
        result("t1", "two"),
        call("t1", { q: 3 }),
        result("t1", "three"),
      ]);
    const entries = fingerprintTranscript(build()).filter(
      (entry) => entry.startsWith("tool-call:") || entry.startsWith("tool-result:"),
    );
    const ids = entries.map((entry) => entry.split(":")[1]);
    expect(ids).toEqual(["t1", "t1", "t1~2", "t1~2", "t1~3", "t1~3"]);
    // Same prompt, same chain: alias numbering cannot depend on run state.
    expect(fingerprintTranscript(build())).toEqual(fingerprintTranscript(build()));
  });

  test("a prompt with unique ids keeps the same entries, order, and format", () => {
    const prompt = asPrompt([
      user("look it up"),
      call("t1", { q: 1 }),
      result("t1", "one"),
      assistant("done"),
    ]);
    expect(fingerprintTranscript(prompt)).toEqual([
      "9903482eaa382b6d2c7d05f860072e0f4e458f1c098d502964c5f3e92e056d2a",
      "tool-call:t1:lookup:6ae0f660046dadcf5fe8462c0e00a062db4c8d67be82f4098c5ea4208d19b076",
      "tool-result:t1:lookup:ok:7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed",
      "a27456caca9c1e08f40a10447e67388c0324629285a0b12a0a863c309b978e2b",
    ]);
  });
});

/**
 * B7/B8: the chain excludes system text by design.
 *
 * That is only safe if the seed identity moves instead. `doStream` folds
 * `settings.system` into `seedIdentity`, so a changed or reordered system
 * message produces the same chain (`"same"`) but a different seed. These two
 * cases pin the compensation: without it, a system change would ship a delta
 * and leave the native session holding the old directive.
 */
describe("system changes are compensated by the seed identity, not the chain", () => {
  const settingsFor = (systemText: string) => ({
    effort: "",
    toolChoice: "auto",
    tools: "tools",
    system: sha256(systemText),
    preamble: "",
  });
  const identity = (prompt: LanguageModelV3Prompt, systemText: string) =>
    seedIdentity({
      rendered: renderTranscriptDetailed(prompt).text,
      model: "muse-spark-1.3",
      settings: settingsFor(systemText),
    });

  test("B7: different system text keeps the chain and moves the render and identity", () => {
    const oneSystem = (system: string) =>
      asPrompt([
        { role: "system", content: system },
        user("hello"),
        assistant("ok"),
        user("continue"),
      ]);
    const before = oneSystem("You are terse.");
    const after = oneSystem("You are verbose.");

    expect(fingerprintTranscript(before)).toEqual(fingerprintTranscript(after));
    expect(renderTranscriptDetailed(before).text).toContain("You are terse.");
    expect(renderTranscriptDetailed(after).text).toContain("You are verbose.");
    expect(renderTranscriptDetailed(before).text).not.toBe(
      renderTranscriptDetailed(after).text,
    );
    expect(identity(before, "You are terse.")).not.toBe(identity(after, "You are verbose."));
  });

  test("B8: reordered system messages keep the chain and move the render and identity", () => {
    const messages = (first: string, second: string) =>
      asPrompt([
        { role: "system", content: first },
        { role: "system", content: second },
        user("hello"),
        assistant("ok"),
        user("continue"),
      ]);
    const before = messages("first directive", "second directive");
    const after = messages("second directive", "first directive");

    expect(fingerprintTranscript(before)).toEqual(fingerprintTranscript(after));
    expect(renderTranscriptDetailed(before).text).not.toBe(
      renderTranscriptDetailed(after).text,
    );
    expect(identity(before, "first directive\n\nsecond directive")).not.toBe(
      identity(after, "second directive\n\nfirst directive"),
    );
  });
});
