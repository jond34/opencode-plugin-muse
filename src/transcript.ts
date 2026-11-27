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

function clip(text: string, limit: number): { readonly text: string; readonly omitted: number } {
  if (text.length <= limit) return { text, omitted: 0 };
  return { text: text.slice(0, limit), omitted: text.length - limit };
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
 * paired by their ids, and a repeated id is rendered once. Long outputs are
 * capped per block and again for the whole transcript, always with an explicit
 * omission marker. The newest user message is kept even when the rest of the
 * budget is gone: it is the request the turn exists to answer.
 */
export function renderTranscriptDetailed(
  prompt: LanguageModelV3Prompt,
  options: RenderOptions = {},
): TranscriptRender {
  const maxToolResult = Math.max(0, options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS);
  const maxTotal = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);

  const blocks: string[] = [];
  const userIndices: number[] = [];
  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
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

  const pushResult = (record: Record<string, unknown>): void => {
    const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
    if (id.length > 0 && seenResults.has(id)) return;
    if (id.length > 0) seenResults.add(id);
    const name = typeof record.toolName === "string" ? record.toolName : "";
    const output = record.output;
    const status = toolResultStatus(output);
    const raw = toolResultText(output);
    const clipped = clip(raw, maxToolResult);
    let body: string;
    if (raw.trim().length === 0) {
      // `status` is already `unknown` for this case; a body is still needed so
      // the block does not look like a successful empty result.
      body = "(no content was returned)";
    } else if (clipped.omitted > 0) {
      body = `${marker(clipped.omitted, "block")}\n${clipped.text}`;
      noteLoss(clipped.omitted, "block");
    } else {
      body = clipped.text;
    }
    blocks.push(
      `<tool_result id="${escapeAttribute(id)}" name="${escapeAttribute(name)}" status="${status}">\n${body}\n</tool_result>`,
    );
    toolBlocks += 1;
  };

  for (const message of prompt) {
    if (message.role === "system") {
      if (message.content.length > 0) blocks.push(message.content);
      continue;
    }
    if (message.role === "user") {
      const text = userContentText(message.content);
      if (text.length > 0) {
        userIndices.push(blocks.length);
        blocks.push(text);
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
        if (part.text.length > 0) blocks.push(part.text);
        continue;
      }
      if (part.type === "tool-call") {
        const id = typeof part.toolCallId === "string" ? part.toolCallId : "";
        if (id.length > 0 && seenCalls.has(id)) continue;
        if (id.length > 0) seenCalls.add(id);
        const name = typeof part.toolName === "string" ? part.toolName : "";
        const clipped = clip(toolCallInputText(part.input), maxToolResult);
        let body = clipped.text;
        if (clipped.omitted > 0) {
          body = `${marker(clipped.omitted, "block")}\n${clipped.text}`;
          noteLoss(clipped.omitted, "block");
        }
        blocks.push(
          `<tool_call id="${escapeAttribute(id)}" name="${escapeAttribute(name)}">${body}</tool_call>`,
        );
        toolBlocks += 1;
        continue;
      }
      if (part.type === "tool-result") pushResult(part);
    }
  }

  const head = toolBlocks > 0 ? [HARNESS_NOTE] : [];
  const headSize = head.reduce((sum, part, index) => sum + part.length + (index > 0 ? 2 : 0), 0);
  // Reserve room for the omission marker so the result stays inside the cap.
  const effectiveMax = Math.max(0, maxTotal - MARKER_RESERVE);

  const headFits = headSize <= effectiveMax;
  const assembled: string[] = headFits ? [...head] : [];
  let used = headFits ? headSize : 0;
  let included = 0;
  for (const block of blocks) {
    const separator = assembled.length > 0 ? 2 : 0;
    if (used + separator + block.length > effectiveMax) break;
    assembled.push(block);
    used += separator + block.length;
    included += 1;
  }

  const kindOf = (): TruncationKind =>
    gapMarkers > 0 && blockMarkers > 0
      ? "mixed"
      : gapMarkers > 0
        ? "transcript"
        : blockMarkers > 0
          ? "block"
          : "none";
  const stats = () => ({
    toolBlocks,
    truncated: markers > 0,
    markers,
    charsOmitted,
    blocksDropped,
    truncationKind: kindOf(),
  });

  if (included === blocks.length) {
    return { text: assembled.join("\n\n"), ...stats() };
  }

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
        headSize +
        blocks
          .slice(included, newestUserIndex)
          .reduce((sum, block) => sum + block.length, 0) +
        droppedAfter +
        clipped.omitted;
      if (omitted <= 0) return { text: clipped.text, ...stats() };
      blocksDropped += blocks.length - 1;
      noteLoss(omitted, "gap");
      const separator = clipped.text.length > 0 ? 2 : 0;
      const notice = fittedMarker(omitted, "gap", Math.max(0, maxTotal - clipped.text.length - separator));
      return {
        text: clipped.text.length > 0 ? `${clipped.text}\n\n${notice}` : notice,
        ...stats(),
      };
    }
    // The harness note is helpful, but not worth the newest message's
    // headroom; when it cannot share the room it counts as omitted content.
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
      (rescueHeadFits ? 0 : headSize) +
      blocks
        .slice(prefixCount, newestUserIndex)
        .reduce((sum, block) => sum + block.length, 0) +
      droppedAfter;
    if (omitted <= 0) return { text: [...prefix, newestUser].join("\n\n"), ...stats() };
    blocksDropped += blocks.length - prefixCount - 1;
    noteLoss(omitted, "gap");
    return {
      text: [...prefix, marker(omitted, "gap"), newestUser].join("\n\n"),
      ...stats(),
    };
  }

  const dropped = blocks.slice(included);
  const omitted = dropped.reduce((sum, block) => sum + block.length, 0) + (headFits ? 0 : headSize);
  if (omitted > 0) {
    blocksDropped += dropped.filter((block) => block.length > 0).length;
    noteLoss(omitted, "gap");
    const head = assembled.join("\n\n");
    const separator = assembled.length > 0 ? 2 : 0;
    const notice = fittedMarker(omitted, "gap", Math.max(0, maxTotal - head.length - separator));
    return {
      text: assembled.length > 0 ? `${head}\n\n${notice}` : notice,
      ...stats(),
    };
  }
  return { text: assembled.join("\n\n"), ...stats() };
}

/** The rendered text; kept as the simple entry point for importers. */
export function renderTranscript(
  prompt: LanguageModelV3Prompt,
  options: RenderOptions = {},
): string {
  return renderTranscriptDetailed(prompt, options).text;
}
