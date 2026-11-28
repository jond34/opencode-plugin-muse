import { createHash } from "node:crypto";
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import { toolCallInputText, toolResultStatus, toolResultText } from "./transcript.js";

/**
 * Transcript identity for the native Muse session.
 *
 * Muse keeps its own conversation. opencode may rewrite the visible transcript
 * (compaction, rewind, or a restored session), and the native session then holds
 * context the new prompt no longer has. Comparing a hash chain of the visible
 * messages detects that without trusting message counts: a rewrite that keeps
 * the same number of messages is still caught.
 *
 * Tool calls and results are part of the chain. A rewrite can change nothing
 * but a tool output (opencode pruning or replacing one), and a text-only chain
 * would call that "same", leaving the native session with a result the prompt
 * no longer contains. System text stays out: opencode rebuilds it every step.
 */

export type Reconciliation = "same" | "compacted" | "diverged";

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic JSON for hashing: object keys sorted at every depth, array
 * order kept, `undefined` object values dropped. A schema's key order is not
 * content, and hashing it as if it were turns a stable prefix into a false
 * reseed.
 */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export interface SeedIdentityInput {
  /** Exactly the text payload written to the wire for this step. */
  readonly rendered: string;
  readonly model: string;
  /**
   * Request-level settings the provider treats as prefix-affecting: effort,
   * tool choice, and a hash of the tool schemas. `undefined` values are
   * omitted so an absent setting and an empty string stay distinct.
   */
  readonly settings?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  /** Image payloads as sent; hashed, never stored. */
  readonly images?: readonly { readonly mediaType: string; readonly data: string }[];
}

/** `<len>:<bytes>` makes a field boundary unforgeable by content. */
function frame(value: string): string {
  return `${value.length}:${value}`;
}

/**
 * The reseed identity: one hash of the bytes a seed sends.
 *
 * A provider decides cache reuse on the rendered prefix, byte-for-byte for
 * Anthropic and after rendering for OpenAI, so the unit is the wire body, not
 * the message ids. Length framing means no separator can be forged by content;
 * settings that change the prefix without touching the body are folded in.
 * `fingerprintTranscript` remains the reconciliation chain ("which turn
 * diverged"), never this decision.
 */
export function seedIdentity(input: SeedIdentityInput): string {
  const fields: string[] = ["muse-seed-v1", input.model, input.rendered];
  const settings = input.settings ?? {};
  const keys = Object.keys(settings)
    .filter((key) => settings[key] !== undefined)
    .sort();
  fields.push(String(keys.length));
  for (const key of keys) fields.push(key, JSON.stringify(settings[key]) ?? "null");
  const images = input.images ?? [];
  fields.push(String(images.length));
  for (const image of images) fields.push(image.mediaType, sha256(image.data));
  return sha256(fields.map(frame).join(""));
}

function fileSignature(part: Record<string, unknown>): string | undefined {
  if (part.type !== "file") return undefined;
  const mediaType = typeof part.mediaType === "string" ? part.mediaType : "application/octet-stream";
  const data = part.data;
  if (typeof data === "string") return `file:${mediaType}:${sha256(data)}`;
  if (data instanceof Uint8Array) {
    return `file:${mediaType}:${sha256(Buffer.from(data).toString("base64"))}`;
  }
  return `file:${mediaType}:`;
}

/**
 * One fingerprint per visible message part, in order.
 *
 * A text-only message contributes one role+content entry, as before. Every tool
 * call and result contributes its own entry at that message's position, keyed
 * by call id and content hash.
 *
 * Repeated ids follow the renderer's rule (`buildTurns` in `transcript.ts`): an
 * identical repeat is dropped, a divergent repeat is kept under a deterministic
 * alias (`id~2`, `id~3`, …). Tracking bare membership here instead would let the
 * chain say "same" while the renderer keeps a body the native session never
 * saw, so the delta would carry stale content. Prompts that contain divergent
 * duplicate ids therefore fingerprint differently (and may reseed once) after
 * this fix; that is the intended correction, not a regression.
 */
export function fingerprintTranscript(prompt: LanguageModelV3Prompt): string[] {
  const fingerprints: string[] = [];
  const seenCalls = new Map<string, string>();
  const seenResults = new Map<string, string>();

  /** The renderer's alias rule: first free `id~N`, starting at 2. */
  const aliasId = (id: string, seen: Map<string, string>): string => {
    for (let index = 2; ; index += 1) {
      const candidate = `${id}~${index}`;
      if (!seen.has(candidate)) return candidate;
    }
  };

  const pushResult = (part: Record<string, unknown>): void => {
    const rawId = typeof part.toolCallId === "string" ? part.toolCallId : "";
    const name = typeof part.toolName === "string" ? part.toolName : "";
    const output = part.output as LanguageModelV3ToolResultOutput | undefined;
    const status = toolResultStatus(output);
    const text = toolResultText(output);
    let id = rawId;
    if (rawId.length > 0) {
      const prior = seenResults.get(rawId);
      if (prior !== undefined) {
        const signature = `${status}\u0000${text}`;
        if (prior === signature) return;
        id = aliasId(rawId, seenResults);
        seenResults.set(id, signature);
      } else {
        seenResults.set(rawId, `${status}\u0000${text}`);
      }
    }
    fingerprints.push(`tool-result:${id}:${name}:${status}:${sha256(text)}`);
  };

  for (const message of prompt) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (typeof part !== "object" || part === null) continue;
        const record = part as unknown as Record<string, unknown>;
        if (record.type === "tool-result") pushResult(record);
      }
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant") continue;

    const chunks: string[] = [];
    for (const part of message.content) {
      if (typeof part === "string") {
        chunks.push(part);
        continue;
      }
      if (typeof part !== "object" || part === null) continue;
      const record = part as unknown as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        chunks.push(record.text);
        continue;
      }
      const file = fileSignature(record);
      if (file !== undefined) chunks.push(file);
    }
    const text = chunks.join("");
    if (text.length > 0) fingerprints.push(sha256(`${message.role}:${text}`));

    for (const part of message.content) {
      if (typeof part !== "object" || part === null) continue;
      const record = part as unknown as Record<string, unknown>;
      if (record.type === "tool-call") {
        const rawId = typeof record.toolCallId === "string" ? record.toolCallId : "";
        const name = typeof record.toolName === "string" ? record.toolName : "";
        const inputText = toolCallInputText(record.input);
        let id = rawId;
        if (rawId.length > 0) {
          const prior = seenCalls.get(rawId);
          if (prior !== undefined) {
            if (prior === inputText) continue;
            id = aliasId(rawId, seenCalls);
            seenCalls.set(id, inputText);
          } else {
            seenCalls.set(rawId, inputText);
          }
        }
        fingerprints.push(`tool-call:${id}:${name}:${sha256(inputText)}`);
        continue;
      }
      if (record.type === "tool-result") pushResult(record);
    }
  }
  return fingerprints;
}

/** Fingerprint of a compaction summary, checked against future prompts. */
export function fingerprintCompactionOutput(summary: string): string {
  return sha256(summary);
}

/**
 * True when the prompt carries a compaction summary this plugin produced.
 *
 * The summary can arrive as a user or assistant message, so every text part is
 * checked rather than only the fingerprint chain.
 */
export function promptContainsCompactionFingerprint(
  prompt: LanguageModelV3Prompt,
  fingerprint: string,
): boolean {
  return findCompactionFingerprint(prompt, [fingerprint]) >= 0;
}

/**
 * Index of the first prompt message carrying one of these compaction digests.
 *
 * The index is the checkpoint boundary: the native window starts there, and
 * everything after it is a delta. `-1` means no digest this plugin produced is
 * present, so the caller must not treat the prompt as a native checkpoint.
 */
export function findCompactionFingerprint(
  prompt: LanguageModelV3Prompt,
  fingerprints: readonly string[],
): number {
  if (fingerprints.length === 0) return -1;
  const matches = (text: string): boolean =>
    fingerprints.some((fingerprint) => sha256(text) === fingerprint);
  for (let index = 0; index < prompt.length; index += 1) {
    const message = prompt[index];
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    const content: unknown = message.content;
    // OpenCode usually sends parts, but a string body is legal on the wire and
    // iterating it would check one character at a time.
    if (typeof content === "string") {
      if (matches(content)) return index;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part === "string") {
        if (matches(part)) return index;
        continue;
      }
      if (typeof part !== "object" || part === null) continue;
      const record = part as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string" && matches(record.text)) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * The index of the first position where the visible transcript changed.
 *
 * `reconcileTranscript` answers *whether* to reseed; this answers *where* the
 * bytes stopped matching, which is what makes a reseed explainable after the
 * fact. A prefix (the current chain starts with the previous one) has no
 * divergence and returns `-1`, as does an empty previous chain.
 */
export function firstDivergence(
  previous: readonly string[],
  current: readonly string[],
): number {
  const shared = Math.min(previous.length, current.length);
  for (let index = 0; index < shared; index += 1) {
    if (previous[index] !== current[index]) return index;
  }
  // Every shared position matched. Growth is a prefix, not a divergence; a
  // shorter chain is a rewind, and the loss starts where it ends.
  return previous.length > current.length ? current.length : -1;
}

/**
 * Classify the current transcript against the native session's history.
 *
 * `"same"` means the native session has seen a prefix of this prompt; the new
 * tail can be sent as a delta. `"compacted"` means a known summary replaced the
 * history. Anything else is `"diverged"`. Both non-`"same"` outcomes need a
 * fresh native session and a full reseed.
 */
export function reconcileTranscript(
  previous: readonly string[],
  current: readonly string[],
  compactionFingerprints: readonly string[],
  prompt: LanguageModelV3Prompt,
): Reconciliation {
  if (current.length >= previous.length) {
    let prefix = true;
    for (let index = 0; index < previous.length; index += 1) {
      if (previous[index] !== current[index]) {
        prefix = false;
        break;
      }
    }
    if (prefix) return "same";
  }
  for (const fingerprint of compactionFingerprints) {
    if (promptContainsCompactionFingerprint(prompt, fingerprint)) return "compacted";
  }
  return "diverged";
}
