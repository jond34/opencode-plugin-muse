import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider";
import { toolResultContentParts, unsupportedFileNotice } from "./attachments.js";
import { contextIntegrityEnabled } from "./flags.js";
import {
  clip,
  fittedMarker,
  marker,
  planRender,
  type Level,
  type PlanTurn,
  type PlanUnit,
  type RenderMemory,
} from "./render-plan.js";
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
  /** The seam the previous render chose, so this one can reuse it. */
  readonly previous?: RenderMemory;
}

const DEFAULT_MAX_TOOL_RESULT_CHARS = 8_000;
const DEFAULT_MAX_TOTAL_CHARS = 120_000;
/** Room kept for the largest omission marker the legacy renderer can emit. */
const MARKER_RESERVE = 128;

const HARNESS_NOTE =
  "[harness note] The tool calls and results below already ran. Their outputs are authoritative; do not repeat a call whose result is present. Content marked [truncated: ...] was omitted for size; do not reconstruct it from memory.";

const EMPTY_RENDER: TranscriptRender = {
  text: "",
  toolBlocks: 0,
  truncated: false,
  markers: 0,
  blockMarkers: 0,
  gapMarkers: 0,
  turnsOmitted: 0,
  seamMoved: false,
  charsOmitted: 0,
  blocksDropped: 0,
  truncationKind: "none",
};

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
  /** Markers for clipped bodies inside a kept turn. */
  readonly blockMarkers: number;
  /** Markers for whole turns or tool evidence removed at the seam. */
  readonly gapMarkers: number;
  /** Turns dropped before the seam, not counting the pinned head turn. */
  readonly turnsOmitted: number;
  /** True when the remembered seam had to move for this render. */
  readonly seamMoved: boolean;
  /** Characters omitted, summed across every marker. */
  readonly charsOmitted: number;
  /** Whole blocks the total cap dropped. */
  readonly blocksDropped: number;
  readonly truncationKind: TruncationKind;
  /** The seam and level this render chose, for the next render to reuse. */
  readonly plan?: RenderMemory;
  /** Which ladder level produced the body. */
  readonly level?: Level;
  /** True when a loss was disclosed into a budget too small to hold it. */
  readonly budgetUnachievable?: boolean;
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
  if (systemBlocks.length === 0) return renderBody(prompt, options);

  const systemText = systemBlocks.join("\n\n");
  const maxTotal = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);
  const rest = renderBody(
    prompt.filter((message) => message.role !== "system"),
    { ...options, maxTotalChars: Math.max(0, maxTotal - systemText.length - 2) },
  );
  return {
    ...rest,
    text: rest.text.length > 0 ? `${systemText}\n\n${rest.text}` : systemText,
  };
}

/**
 * The integrity flag names the policy, not the disclosure: `=0` restores the
 * old prefix fill for one release so the two can be diffed. It is deleted once
 * the differential suite agrees.
 */
function renderBody(prompt: LanguageModelV3Prompt, options: RenderOptions): TranscriptRender {
  return contextIntegrityEnabled() ? renderWithPlan(prompt, options) : renderLegacyReplay(prompt, options);
}

/** A stable, cheap content digest: length plus an FNV-1a of the text. */
function signatureOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${text.length}:${hash.toString(16)}`;
}

function textUnit(text: string): PlanUnit {
  return {
    kind: "text",
    bodyChars: text.length,
    tool: false,
    read: () => ({ text, omitted: 0 }),
  };
}

function noteUnit(text: string): PlanUnit {
  return {
    kind: "note",
    bodyChars: text.length,
    tool: false,
    read: () => ({ text, omitted: 0 }),
  };
}

function toolCallUnit(id: string, name: string, body: string): PlanUnit {
  return {
    kind: "tool-call",
    bodyChars: body.length,
    tool: true,
    read(limit) {
      const clipped = clip(body, limit);
      const lead = clipped.omitted > 0 ? `${marker(clipped.omitted, "block")}\n` : "";
      return {
        text: `<tool_call id="${escapeAttribute(id)}" name="${escapeAttribute(name)}">${lead}${neutralizeEnvelope(clipped.text)}</tool_call>`,
        omitted: clipped.omitted,
      };
    },
  };
}

function toolResultUnit(id: string, name: string, status: string, body: string): PlanUnit {
  const label = name.length > 0 ? name : "a tool call";
  const open = `<tool_result id="${escapeAttribute(id)}" name="${escapeAttribute(name)}"`;
  return {
    kind: "tool-result",
    bodyChars: body.length,
    tool: true,
    read(limit) {
      const clipped = clip(body, limit);
      let rendered: string;
      if (body.trim().length === 0) {
        // `status` is already `unknown` for this case; a body is still needed so
        // the block does not look like a successful empty result.
        rendered = "(no content was returned)";
      } else if (clipped.omitted > 0) {
        rendered = `${marker(clipped.omitted, "block")}\n${neutralizeEnvelope(clipped.text)}`;
      } else {
        rendered = neutralizeEnvelope(clipped.text);
      }
      return { text: `${open} status="${status}">\n${rendered}\n</tool_result>`, omitted: clipped.omitted };
    },
    stub() {
      if (body.length === 0) {
        return { text: `${open} status="${status}">\n(no content was recorded for this result)\n</tool_result>`, omitted: 0 };
      }
      const stubBody = `[truncated: ${body.length} chars omitted] the result of "${label}" is not in this transcript; re-run the call to recover it. Do not describe its contents from memory.`;
      return { text: `${open} status="omitted">\n${stubBody}\n</tool_result>`, omitted: body.length };
    },
  };
}

/**
 * Turn the prompt into eviction units.
 *
 * A turn starts at a user message. Tool calls and results inside a turn are
 * separate units but one eviction unit: the plan never cuts between them. A
 * repeated id with identical content is one unit; a divergent duplicate is
 * renamed and keeps a note beside it, so nothing disappears silently.
 */
function buildTurns(
  prompt: LanguageModelV3Prompt,
  maxBody: number,
): { turns: PlanTurn[]; headTurn: number } {
  const turns: PlanTurn[] = [];
  let units: PlanUnit[] = [];
  let headTurn = -1;
  const seenCalls = new Map<string, string>();
  const seenResults = new Map<string, string>();

  const flush = (): void => {
    if (units.length === 0) return;
    // Identity must survive appends: hash the turn's shape plus the head of its
    // first unit, not its index, so a remembered seam is still findable after
    // new turns arrive.
    const shape = units.map((unit) => `${unit.kind}:${unit.bodyChars}`).join("|");
    const lead = units[0]!.read(Math.min(maxBody, 512)).text;
    turns.push({ units, signature: signatureOf(`${shape}\u0000${lead}`) });
    units = [];
  };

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
        if (prior === signature) return;
        id = alias(rawId, seenResults);
        units.push(
          noteUnit(
            `[note: a second tool_result reused id "${rawId}"; it is kept as "${id}" so its content is not lost.]`,
          ),
        );
        seenResults.set(id, signature);
      } else {
        seenResults.set(rawId, signature);
      }
    }
    units.push(toolResultUnit(id, name, status, raw));
  };

  for (const message of prompt) {
    if (message.role === "user") {
      flush();
      const text = userContentText(message.content);
      if (text.length > 0) {
        if (headTurn < 0) headTurn = turns.length;
        units.push(textUnit(text));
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
        if (part.text.length > 0) units.push(textUnit(part.text));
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
            units.push(
              noteUnit(
                `[note: a second tool_call reused id "${rawId}"; it is kept as "${id}" so its content is not lost.]`,
              ),
            );
            seenCalls.set(id, inputText);
          } else {
            seenCalls.set(rawId, inputText);
          }
        }
        units.push(toolCallUnit(id, name, inputText));
        continue;
      }
      if (part.type === "tool-result") pushResult(part);
    }
  }
  flush();
  return { turns, headTurn: headTurn < 0 ? 0 : headTurn };
}

function kindOf(blockMarkers: number, gapMarkers: number): TruncationKind {
  if (gapMarkers > 0 && blockMarkers > 0) return "mixed";
  if (gapMarkers > 0) return "transcript";
  if (blockMarkers > 0) return "block";
  return "none";
}

function renderWithPlan(prompt: LanguageModelV3Prompt, options: RenderOptions): TranscriptRender {
  const maxBody = Math.max(0, options.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS);
  const budget = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);
  const { turns, headTurn } = buildTurns(prompt, maxBody);
  if (turns.length === 0) return EMPTY_RENDER;
  const plan = planRender({
    turns,
    budget,
    note: HARNESS_NOTE,
    headTurn,
    maxBodyChars: maxBody,
    ...(options.previous === undefined ? {} : { memory: options.previous }),
  });
  const anchor = plan.memory.anchor;
  let turnsOmitted = 0;
  for (let index = 0; index < anchor && index < turns.length; index += 1) {
    if (index !== headTurn) turnsOmitted += 1;
  }
  // A move is only a move when the old seam was still findable in this prompt.
  // After a compaction or fork the signature is gone, which is a rebuild, not a
  // hysteresis decision.
  const seamMoved =
    options.previous !== undefined &&
    options.previous.anchorSignature.length > 0 &&
    options.previous.anchorSignature !== plan.memory.anchorSignature &&
    turns.some((turn) => turn.signature === options.previous!.anchorSignature);
  return {
    text: plan.parts.join("\n\n"),
    toolBlocks: plan.toolBlocks,
    truncated: plan.markers > 0,
    markers: plan.markers,
    blockMarkers: plan.blockMarkers,
    gapMarkers: plan.gapMarkers,
    turnsOmitted,
    seamMoved,
    charsOmitted: plan.charsOmitted,
    blocksDropped: plan.blocksDropped,
    truncationKind: kindOf(plan.blockMarkers, plan.gapMarkers),
    plan: plan.memory,
    level: plan.level,
    budgetUnachievable: plan.budgetUnachievable,
  };
}

/**
 * The prefix fill this release replaces. Kept behind `MUSE_CONTEXT_INTEGRITY=0`
 * for one commit so the differential suite can compare the two; it is deleted
 * once that suite agrees.
 */
function renderLegacyReplay(prompt: LanguageModelV3Prompt, options: RenderOptions): TranscriptRender {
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
    const text = kept.join("\n\n");
    // A loss marker only counts if it is in the text. A marker inside a block
    // that the cap then dropped is not a disclosure, and at a cap too small for
    // the marker itself there is none.
    const emitted = text.split("\n").filter((line) => line.startsWith("[truncat")).length;
    // Split the emitted count back into its two shapes. The legacy path has no
    // turn model, so `turnsOmitted` stays 0 and `blocksDropped` carries that
    // information until the path is deleted.
    const emittedBlock = emitted === 0 ? 0 : Math.min(blockMarkers, emitted);
    const emittedGap = emitted - emittedBlock;
    return {
      text,
      toolBlocks: keptToolBlocks,
      truncated: emitted > 0,
      markers: emitted,
      blockMarkers: emittedBlock,
      gapMarkers: emittedGap,
      turnsOmitted: 0,
      seamMoved: false,
      charsOmitted,
      blocksDropped,
      truncationKind: emitted > 0 ? kindOf() : "none",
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
