import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import { toolResultContentParts, unsupportedFileNotice } from "./attachments.js";
import { textOfContent } from "./shared.js";

/**
 * Faithful transcript rendering for a fresh native Muse session.
 *
 * OpenCode owns the conversation. When a native session has to be rebuilt
 * (fork, restart into a new session, or a rewrite), the prompt is replayed as
 * text. An earlier renderer kept only user and assistant text and relied on
 * tool calls "replaying live via the bridge"; that is false after a rebuild,
 * where there is no live turn to replay into, so the model saw claims about
 * tool results it never received. This renderer keeps the calls and results,
 * with their ids, so the rebuilt session has the same facts as a live one.
 */

export interface RenderOptions {
  /** Per tool-call input or tool-result output cap. Defaults to 8_000 chars. */
  readonly maxToolResultChars?: number;
  /** Whole-transcript cap. Blocks past it are dropped with a marker. */
  readonly maxTotalChars?: number;
}

const DEFAULT_MAX_TOOL_RESULT_CHARS = 8_000;
const DEFAULT_MAX_TOTAL_CHARS = 120_000;
/** Room kept for the largest omission marker the renderer can emit. */
const MARKER_RESERVE = 128;

const HARNESS_NOTE =
  "[harness note] The tool calls and results below already ran. Their outputs are authoritative; do not repeat a call whose result is present. Content marked [truncated: ...] was omitted for size; do not reconstruct it from memory.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Clip without splitting a surrogate pair. A lone high surrogate becomes
 * U+FFFD on UTF-8 encode, and a provider that validates UTF-8 rejects the whole
 * turn. Grapheme clusters (ZWJ emoji, flags) may still split; only encoding
 * validity is guaranteed here.
 */
function clip(text: string, limit: number): { readonly text: string; readonly omitted: number } {
  if (text.length <= limit) return { text, omitted: 0 };
  let end = limit;
  // Step back while the code unit at the boundary is a low surrogate whose
  // partner would be cut off.
  while (end > 0 && end < text.length) {
    const code = text.charCodeAt(end);
    const isLow = code >= 0xdc00 && code <= 0xdfff;
    if (!isLow) break;
    const previous = text.charCodeAt(end - 1);
    if (previous < 0xd800 || previous > 0xdbff) break;
    end -= 1;
  }
  return { text: text.slice(0, end), omitted: text.length - end };
}

/**
 * Neutralize the only sequences that can close the envelope from inside a body.
 * Tool output is untrusted: a result containing `</tool_result>` could end its
 * own block and fabricate a role turn after it. Only the exact tag delimiters
 * are escaped, so ordinary `<` in code and markup is preserved.
 */
function neutralizeEnvelope(text: string): string {
  return text.replace(/<(\/?)\s*(tool_call|tool_result)\b/gi, (_match, close: string, tag: string) => {
    return `&lt;${close}${tag.toLowerCase()}`;
  });
}

/**
 * The marker is self-describing and sits at the position of the loss: a
 * partial block gets it before the retained text, because a trailing
 * `[partial]` is the form readers and models skip. It says how much went and
 * forbids answering from memory, so a marker is never decoration.
 */
function marker(omitted: number, where: "block" | "gap"): string {
  const place = where === "block" ? " from the end of this block" : " here";
  return `[truncated: ${omitted} chars omitted${place}; do not reconstruct them from memory.]`;
}

/**
 * A marker that fits a cap smaller than the full sentence. A cap below even
 * `[truncated]` cannot carry a meaningful notice; the slice keeps the contract
 * that the rendered text never exceeds the requested cap.
 */
function fittedMarker(omitted: number, where: "block" | "gap", maxChars: number): string {
  const full = marker(omitted, where);
  if (full.length <= maxChars) return full;
  const short = `[truncated: ${omitted} chars omitted]`;
  if (short.length <= maxChars) return short;
  const compact = "[truncated]";
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, Math.max(0, maxChars));
}

export function toolCallInputText(input: unknown): string {
  if (typeof input === "string") return input;
  if (input === undefined) return "";
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return String(input);
  }
}

/**
 * A tool result's status. `unknown` covers a part whose output is absent:
 * opencode can hand the compaction hook a `tool-result` it never filled in,
 * and calling that `ok` would put a claim in the digest the model never saw.
 * It used to throw instead, which failed the whole compaction.
 */
export function toolResultStatus(output: unknown): "ok" | "error" | "unknown" {
  if (!isRecord(output)) return "unknown";
  const isError =
    output.type === "error-text" ||
    output.type === "error-json" ||
    output.type === "execution-denied";
  if (isError) return "error";
  // `ok` is a claim that the result body is present. An empty body from a
  // successful call cannot support that claim, so it is `unknown` instead.
  return toolResultText(output).trim().length > 0 ? "ok" : "unknown";
}

/** The text a tool result carries, mirroring `toToolResult` in the model. */
export function toolResultText(output: unknown): string {
  if (!isRecord(output)) return "";
  switch (output.type) {
    case "text":
    case "error-text":
      return typeof output.value === "string" ? output.value : "";
    case "execution-denied":
      return typeof output.reason === "string" ? output.reason : "Tool execution was denied by the user.";
    case "json":
    case "error-json":
      try {
        return JSON.stringify(output.value) ?? "";
      } catch {
        return String(output.value);
      }
    case "content":
      return toolResultContentParts(output.value)?.text ?? "";
    default:
      return "";
  }
}

/**
 * True when the prompt carries conversation before the newest user message.
 *
 * A first-ever request is only a system message plus one user message; seeding
 * that as a "full transcript" would duplicate OpenCode's stock prompt inside
 * the user turn for no benefit. A fork or a rewrite carries assistant or tool
 * messages and must be replayed whole.
 */
export function promptHasHistory(prompt: LanguageModelV3Prompt): boolean {
  let userMessages = 0;
  for (const message of prompt) {
    if (message.role === "assistant" || message.role === "tool") return true;
    if (message.role === "user") userMessages += 1;
  }
  return userMessages > 1;
}

export type TruncationKind = "none" | "block" | "transcript" | "images" | "mixed";

export interface TranscriptRender {
  readonly text: string;
  /** Tool call/result blocks that made it into the body. */
  readonly toolBlocks: number;
  /** True when any omission marker was emitted, at any granularity. */
  readonly truncated: boolean;
  /** Markers emitted, one per loss. */
  readonly markers: number;
  /** Characters omitted, summed across every marker. */
  readonly charsOmitted: number;
  /** Whole blocks the total cap dropped. */
  readonly blocksDropped: number;
  readonly truncationKind: TruncationKind;
}

/** Text for a user message, naming any attachment Muse cannot forward. */
function userContentText(content: unknown): string {
  const text = textOfContent(content);
  if (!Array.isArray(content)) return text;
  const notices: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "file") continue;
    const notice = unsupportedFileNotice(part);
    if (notice !== undefined) notices.push(notice);
  }
  return [text, ...notices].filter((part) => part.length > 0).join("\n\n");
}

/**
 * Render a prompt as the text body of a fresh Muse turn, with its shape.
 *
 * Order is the prompt's order; nothing is regrouped. Tool calls and results are
 * paired by their ids; a repeated id with identical content is rendered once,
 * and one with different content is renamed and named rather than collapsed.
 * Long outputs are capped per block and again for the whole transcript, always
 * with an explicit omission marker. The newest user message is kept even when
 * the rest of the budget is gone: it is the request the turn exists to answer.
 *
 * System messages are rendered first and never counted against the replay
 * budget. They govern the turn, so evicting them is the same failure as losing
 * the newest question; the cap applies to replayable history. A system prompt
 * larger than the whole cap is still emitted whole, which is the one case where
 * the output may exceed `maxTotalChars`.
 */
export function renderTranscriptDetailed(
  prompt: LanguageModelV3Prompt,
  options: RenderOptions = {},
): TranscriptRender {
  const systemBlocks = prompt
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .filter((content) => content.length > 0);
  if (systemBlocks.length === 0) return renderReplay(prompt, options);

  const systemText = systemBlocks.join("\n\n");
  const maxTotal = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);
  const rest = renderReplay(
    prompt.filter((message) => message.role !== "system"),
    { ...options, maxTotalChars: Math.max(0, maxTotal - systemText.length - 2) },
  );
  return {
    ...rest,
    text: rest.text.length > 0 ? `${systemText}\n\n${rest.text}` : systemText,
  };
}

function renderReplay(prompt: LanguageModelV3Prompt, options: RenderOptions): TranscriptRender {
  const maxToolResult = Math.max(0, options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS);
  const maxTotal = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);

  const blocks: string[] = [];
  /** Parallel to `blocks`; true when the block is a tool call or result. */
  const isToolBlock: boolean[] = [];
  const userIndices: number[] = [];
  /** id -> serialized content, so a duplicate can be compared, not just skipped. */
  const seenCalls = new Map<string, string>();
  const seenResults = new Map<string, string>();
  let toolBlocks = 0;
  let markers = 0;
  let charsOmitted = 0;
  let blocksDropped = 0;
  let blockMarkers = 0;
  let gapMarkers = 0;

  const noteLoss = (omitted: number, where: "block" | "gap"): void => {
    markers += 1;
    charsOmitted += omitted;
    if (where === "block") blockMarkers += 1;
    else gapMarkers += 1;
  };

  const pushBlock = (text: string, tool: boolean): void => {
    blocks.push(text);
    isToolBlock.push(tool);
  };

  /** A free `id~2`, `id~3`, … so a divergent duplicate keeps its content. */
  const alias = (id: string, seen: Map<string, string>): string => {
    for (let index = 2; ; index += 1) {
      const candidate = `${id}~${index}`;
      if (!seen.has(candidate)) return candidate;
    }
  };

  const pushResult = (record: Record<string, unknown>): void => {
    const rawId = typeof record.toolCallId === "string" ? record.toolCallId : "";
    const name = typeof record.toolName === "string" ? record.toolName : "";
    const output = record.output;
    const status = toolResultStatus(output);
    const raw = toolResultText(output);
    const signature = `${status}\u0000${raw}`;
    let id = rawId;
    if (rawId.length > 0) {
      const prior = seenResults.get(rawId);
      if (prior !== undefined) {
        // A literal replay duplicate carries nothing new; a divergent one does,
        // and deduping first-wins would make a fork or rewind invisible.
        if (prior === signature) return;
        id = alias(rawId, seenResults);
        pushBlock(
          `[note: a second tool_result reused id "${rawId}"; it is kept as "${id}" so its content is not lost.]`,
          false,
        );
        seenResults.set(id, signature);
      } else {
        seenResults.set(rawId, signature);
      }
    }
    const clipped = clip(raw, maxToolResult);
    let body: string;
    if (raw.trim().length === 0) {
      // `status` is already `unknown` for this case; a body is still needed so
      // the block does not look like a successful empty result.
      body = "(no content was returned)";
    } else if (clipped.omitted > 0) {
      body = `${marker(clipped.omitted, "block")}\n${neutralizeEnvelope(clipped.text)}`;
      noteLoss(clipped.omitted, "block");
    } else {
      body = neutralizeEnvelope(clipped.text);
    }
    pushBlock(
      `<tool_result id="${escapeAttribute(id)}" name="${escapeAttribute(name)}" status="${status}">\n${body}\n</tool_result>`,
      true,
    );
    toolBlocks += 1;
  };

  for (const message of prompt) {
    if (message.role === "user") {
      const text = userContentText(message.content);
      if (text.length > 0) {
        userIndices.push(blocks.length);
        pushBlock(text, false);
      }
      continue;
    }
    if (message.role === "tool") {
      for (const part of message.content) {
        if (isRecord(part) && part.type === "tool-result") pushResult(part);
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (!isRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        if (part.text.length > 0) pushBlock(part.text, false);
        continue;
      }
      if (part.type === "tool-call") {
        const rawId = typeof part.toolCallId === "string" ? part.toolCallId : "";
        const name = typeof part.toolName === "string" ? part.toolName : "";
        const inputText = toolCallInputText(part.input);
        let id = rawId;
        if (rawId.length > 0) {
          const prior = seenCalls.get(rawId);
          if (prior !== undefined) {
            if (prior === inputText) continue;
            id = alias(rawId, seenCalls);
            pushBlock(
              `[note: a second tool_call reused id "${rawId}"; it is kept as "${id}" so its content is not lost.]`,
              false,
            );
            seenCalls.set(id, inputText);
          } else {
            seenCalls.set(rawId, inputText);
          }
        }
        const clipped = clip(inputText, maxToolResult);
        let body = neutralizeEnvelope(clipped.text);
        if (clipped.omitted > 0) {
          body = `${marker(clipped.omitted, "block")}\n${neutralizeEnvelope(clipped.text)}`;
          noteLoss(clipped.omitted, "block");
        }
        pushBlock(
          `<tool_call id="${escapeAttribute(id)}" name="${escapeAttribute(name)}">${body}</tool_call>`,
          true,
        );
        toolBlocks += 1;
        continue;
      }
      if (part.type === "tool-result") pushResult(part);
    }
  }

  const totalToolBlocks = toolBlocks;
  const head = totalToolBlocks > 0 ? [HARNESS_NOTE] : [];
  const headSize = head.reduce((sum, part, index) => sum + part.length + (index > 0 ? 2 : 0), 0);

  const assemble = (budget: number): { parts: string[]; count: number; headFits: boolean } => {
    const fitsHead = headSize <= budget;
    const parts: string[] = fitsHead ? [...head] : [];
    let size = fitsHead ? headSize : 0;
    let count = 0;
    for (const block of blocks) {
      const separator = parts.length > 0 ? 2 : 0;
      if (size + separator + block.length > budget) break;
      parts.push(block);
      size += separator + block.length;
      count += 1;
    }
    return { parts, count, headFits: fitsHead };
  };

  // Use the whole cap while everything fits; only once something must be
  // omitted does room get reserved for the marker that will disclose it.
  let effectiveMax = maxTotal;
  let plan = assemble(effectiveMax);
  if (plan.count < blocks.length) {
    effectiveMax = Math.max(0, maxTotal - MARKER_RESERVE);
    plan = assemble(effectiveMax);
  }
  const { parts: assembled, count: included } = plan;

  const kindOf = (): TruncationKind =>
    gapMarkers > 0 && blockMarkers > 0
      ? "mixed"
      : gapMarkers > 0
        ? "transcript"
        : blockMarkers > 0
          ? "block"
          : "none";

  /** Tool blocks actually present in `blocks[from, to)`. */
  const toolBlocksIn = (from: number, to: number): number => {
    let count = 0;
    for (let index = from; index < to && index < isToolBlock.length; index += 1) {
      if (isToolBlock[index]) count += 1;
    }
    return count;
  };

  /**
   * Join and report. `toolBlocks` is derived from the kept blocks, never from
   * the pre-cap count, because the harness note and the ledger both assert that
   * the results below are present. When no tool block survived, the note has
   * nothing to describe and is dropped rather than left as a false claim.
   */
  const emit = (parts: string[], keptToolBlocks: number): TranscriptRender => {
    const kept = keptToolBlocks > 0 ? parts : parts.filter((part, index) => !(index === 0 && part === HARNESS_NOTE));
    return {
      text: kept.join("\n\n"),
      toolBlocks: keptToolBlocks,
      truncated: markers > 0,
      markers,
      charsOmitted,
      blocksDropped,
      truncationKind: kindOf(),
    };
  };

  if (included === blocks.length) return emit(assembled, totalToolBlocks);

  const newestUserIndex =
    userIndices.length > 0 ? userIndices[userIndices.length - 1]! : undefined;
  // A plain prefix drops the newest user message, which is the request the turn
  // exists to answer; Muse would replay the older work instead (issue #21).
  // Keep that block and move the omission marker to the gap.
  if (newestUserIndex !== undefined && newestUserIndex >= included) {
    const newestUser = blocks[newestUserIndex]!;
    const droppedAfter = blocks
      .slice(newestUserIndex + 1)
      .reduce((sum, block) => sum + block.length, 0);
    const room = effectiveMax - newestUser.length - 4;
    if (room < 0) {
      const clipped = clip(newestUser, Math.max(0, effectiveMax - 2));
      const omitted =
        blocks
          .slice(included, newestUserIndex)
          .reduce((sum, block) => sum + block.length, 0) +
        droppedAfter +
        clipped.omitted;
      if (omitted <= 0) return emit([clipped.text], 0);
      blocksDropped += blocks.length - 1;
      noteLoss(omitted, "gap");
      const separator = clipped.text.length > 0 ? 2 : 0;
      const notice = fittedMarker(omitted, "gap", Math.max(0, maxTotal - clipped.text.length - separator));
      return emit(clipped.text.length > 0 ? [clipped.text, notice] : [notice], 0);
    }
    // The harness note is helpful, but not worth the newest message's
    // headroom. It is framing, not conversation, so its absence is not a
    // content loss and is not counted in `charsOmitted`.
    const prefix: string[] = [];
    let prefixUsed = 0;
    const rescueHeadFits = headSize <= room;
    if (rescueHeadFits) {
      prefix.push(...head);
      prefixUsed = headSize;
    }
    for (let index = 0; index < newestUserIndex; index += 1) {
      const block = blocks[index]!;
      const separator = prefix.length > 0 ? 2 : 0;
      if (prefixUsed + separator + block.length > room) break;
      prefix.push(block);
      prefixUsed += separator + block.length;
    }
    const prefixCount = prefix.length - (rescueHeadFits ? head.length : 0);
    const omitted =
      blocks
        .slice(prefixCount, newestUserIndex)
        .reduce((sum, block) => sum + block.length, 0) +
      droppedAfter;
    const keptToolBlocks = toolBlocksIn(0, prefixCount);
    if (omitted <= 0) return emit([...prefix, newestUser], keptToolBlocks);
    blocksDropped += blocks.length - prefixCount - 1;
    noteLoss(omitted, "gap");
    return emit([...prefix, marker(omitted, "gap"), newestUser], keptToolBlocks);
  }

  const dropped = blocks.slice(included);
  const omitted = dropped.reduce((sum, block) => sum + block.length, 0);
  if (omitted > 0) {
    blocksDropped += dropped.filter((block) => block.length > 0).length;
    noteLoss(omitted, "gap");
    const prefixText = assembled.join("\n\n");
    const separator = assembled.length > 0 ? 2 : 0;
    const notice = fittedMarker(omitted, "gap", Math.max(0, maxTotal - prefixText.length - separator));
    return emit(
      assembled.length > 0 ? [...assembled, notice] : [notice],
      toolBlocksIn(0, included),
    );
  }
  return emit(assembled, totalToolBlocks);
}

/** The rendered text; kept as the simple entry point for importers. */
export function renderTranscript(
  prompt: LanguageModelV3Prompt,
  options: RenderOptions = {},
): string {
  return renderTranscriptDetailed(prompt, options).text;
}
