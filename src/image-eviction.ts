import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { omissionStub } from "./attachments.js";
import { FALLBACK_CONTEXT_LIMIT } from "./model-limits.js";

/**
 * T9b image eviction.
 *
 * The prompt sends every image it is given until it cannot. This module decides
 * when an image has to leave the prompt, which image, and what the replacement
 * text is allowed to say. It is a decision layer only: nothing here calls a
 * provider, reads a ledger, or touches the request path.
 *
 * Two things are deliberately conservative:
 *
 * 1. The trigger is a floor as well as a fraction. Until T7 records a measured
 *    window, a 128k fallback makes 5% smaller than the frozen 12,500-token
 *    floor, so the ledger records `triggerBasis: "floor"` and no claim is made
 *    that eviction happens at the true 5% point.
 * 2. The stub repeats only facts observed at eviction time. An OCR excerpt is
 *    included only when a caller passes one that was actually stored; the
 *    module never invents one.
 */

/** Anthropic prices an image in 28-pixel patches: one patch is one token. */
export const IMAGE_PATCH_PX = 28;
/** Fallback image-token floor, in tokens. */
export const IMAGE_TOKEN_FLOOR = 12_500;
/** The image count above which the provider lowers its dimension cap. */
export const IMAGE_COUNT_LIMIT = 20;
/** P-16 pressure band over the cached prefix. */
export const PRESSURE_BAND = { min: 0.6, max: 0.7 } as const;
/** P-16 freed-share target for one event. */
export const FREED_SHARE_TARGET = { min: 0.25, max: 0.33 } as const;
/** Memo 32 rewrite-versus-cache break-even constant. */
export const BREAK_EVEN_BASE = 12.5;

export type TriggerBasis = "host" | "prior" | "floor";
export type CacheEpochClass = "5m" | "30m" | "1h";

export interface EvictionImage {
  /** Stable within one prompt; used by open-pair protection and tests. */
  readonly id: string;
  /** Index of the turn that carries the image. */
  readonly turnIndex: number;
  /** Global order, oldest lowest. Whole-image eviction is oldest-first. */
  readonly order: number;
  readonly width: number;
  readonly height: number;
  readonly mediaType: string;
  /** Observed source facts. Never guessed from pixels. */
  readonly timestamp?: string;
  readonly toolName?: string;
  readonly url?: string;
  readonly altText?: string;
  /**
   * Present only when OCR actually ran and its text was stored. The caller is
   * responsible for that authority; this module forwards it verbatim.
   */
  readonly ocrExcerpt?: string;
}

export interface EvictionWindow {
  readonly tokens: number;
  readonly source: Exclude<TriggerBasis, "floor">;
}

export interface EvictionRequest {
  readonly images: readonly EvictionImage[];
  /** Host or prior window; omitted means the labeled floor is the basis. */
  readonly window?: EvictionWindow;
  /** Tokens in the cached prefix. The freed share is measured against this. */
  readonly prefixTokens: number;
  /** Requests the freed prefix would otherwise have served before TTL. */
  readonly requestsRemaining: number;
  /** One cache epoch is one TTL window; callers key it, this module enforces it. */
  readonly epochKey: string;
  readonly epochClass: CacheEpochClass;
  /** Images in the newest user turn are protected. */
  readonly newestUserTurnIndex: number;
  /** Images inside an open tool-call/tool-result pair are protected. */
  readonly openPairImageIds?: readonly string[];
  /** Family dimension cap for the token price: 1,568 standard, 2,576 on 4.7+. */
  readonly familyCapPx?: 1568 | 2576;
  /** Only used in the stub, so a replay produces the same text. */
  readonly evictedAt?: string;
}

export interface EvictionTrigger {
  readonly kind: "tokens" | "count";
  readonly basis: TriggerBasis;
  readonly threshold: number;
  readonly observed: number;
}

export interface EvictionStub {
  /** The `omissionStub` sentence plus observed facts only. */
  readonly text: string;
  readonly facts: readonly string[];
}

export interface EvictedImage {
  readonly id: string;
  readonly tokens: number;
  readonly stub: EvictionStub;
}

export interface EvictionGuard {
  readonly pressure: number;
  readonly breakEven: number;
  readonly freedShare: number;
  readonly requestsRemaining: number;
}

export type EvictionRefusal =
  | "below-threshold"
  | "below-pressure-band"
  | "nothing-eligible"
  | "break-even"
  | "epoch";

/** The fields the ledger row records; no user content, pixels, or OCR text. */
export interface EvictionLedgerRow {
  readonly evictedImages: number;
  readonly freedImageTokens: number;
  readonly triggerBasis: TriggerBasis;
  readonly epochClass: CacheEpochClass;
  readonly guard: EvictionGuard;
}

export interface EvictionDecision {
  readonly status: "none" | "evict";
  readonly reason?: EvictionRefusal;
  /**
   * True when a refused event was forced by the 20-image provider limit, so a
   * caller must disclose the conflict rather than treat the refusal as safe.
   */
  readonly hardLimit?: boolean;
  readonly trigger?: EvictionTrigger;
  readonly evicted?: readonly EvictedImage[];
  readonly freedImageTokens?: number;
  readonly remainingImageTokens?: number;
  /** The token trigger no longer fires after the event; count always clears. */
  readonly triggerCleared?: boolean;
  readonly guard?: EvictionGuard;
  readonly epochClass: CacheEpochClass;
  /** Present only when `status` is `evict`. */
  readonly ledger?: EvictionLedgerRow;
  /** Stub text for the whole event, in eviction order. */
  readonly stubText?: string;
}

/** One eviction per cache epoch, persisted across restart. */
export interface EvictionEpochStore {
  has(key: string): boolean;
  record(key: string, epochClass: CacheEpochClass, at: string): void;
}

export class MemoryEvictionEpochStore implements EvictionEpochStore {
  private readonly seen = new Map<string, { epochClass: CacheEpochClass; at: string }>();

  has(key: string): boolean {
    return this.seen.has(key);
  }

  record(key: string, epochClass: CacheEpochClass, at: string): void {
    this.seen.set(key, { epochClass, at });
  }
}

interface EpochFile {
  readonly version: 1;
  readonly events: Readonly<Record<string, { readonly epochClass: CacheEpochClass; readonly at: string }>>;
}

/**
 * File-backed epoch store. A corrupt file is an error, not an empty history:
 * silently resetting would allow a second eviction inside one TTL.
 */
export class FileEvictionEpochStore implements EvictionEpochStore {
  constructor(private readonly path: string) {}

  private read(): EpochFile {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, events: {} };
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { events?: unknown }).events !== "object" ||
      (parsed as { events?: unknown }).events === null
    ) {
      throw new Error(`image-eviction: epoch store ${this.path} is not version 1`);
    }
    return parsed as EpochFile;
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.read().events, key);
  }

  record(key: string, epochClass: CacheEpochClass, at: string): void {
    const current = this.read();
    const next: EpochFile = {
      version: 1,
      events: { ...current.events, [key]: { epochClass, at } },
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(temporary, this.path);
  }
}

/** `⌈w/28⌉ · ⌈h/28⌉` after clamping the long edge to the family cap. */
export function imageTokenCost(width: number, height: number, familyCapPx = 1568): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  const longEdge = Math.max(width, height);
  const scale = longEdge > familyCapPx ? familyCapPx / longEdge : 1;
  const shownWidth = Math.max(1, Math.floor(width * scale));
  const shownHeight = Math.max(1, Math.floor(height * scale));
  return Math.ceil(shownWidth / IMAGE_PATCH_PX) * Math.ceil(shownHeight / IMAGE_PATCH_PX);
}

/** The trigger threshold; a floor is reported as a floor. */
export function imageTokenThreshold(window?: EvictionWindow): { threshold: number; basis: TriggerBasis } {
  if (window === undefined) return { threshold: IMAGE_TOKEN_FLOOR, basis: "floor" };
  return { threshold: Math.max(0.05 * window.tokens, IMAGE_TOKEN_FLOOR), basis: window.source };
}

function observedFacts(image: EvictionImage, evictedAt: string | undefined): string[] {
  const facts: string[] = [];
  const at = image.timestamp ?? evictedAt;
  if (at !== undefined) facts.push(`observed ${at}`);
  facts.push(`${image.width}×${image.height} ${image.mediaType}`);
  if (image.toolName !== undefined) facts.push(`from tool ${image.toolName}`);
  if (image.url !== undefined) facts.push(`from ${image.url}`);
  if (image.altText !== undefined) facts.push(`alt text "${image.altText}"`);
  if (image.ocrExcerpt !== undefined) facts.push(`stored OCR excerpt "${image.ocrExcerpt}"`);
  return facts;
}

/**
 * The stub for one evicted image. The omission sentence comes from the shared
 * L3 entry point; the parenthetical carries only facts observed above. There
 * is no invented OCR, filename, or label.
 */
export function evictionStub(image: EvictionImage, tokens: number, evictedAt?: string): EvictionStub {
  const facts = observedFacts(image, evictedAt);
  const name = image.altText ?? image.toolName;
  const base = omissionStub({
    kind: "image",
    name,
    quantity: `${tokens} image tokens`,
    recovery: "ask the user to attach it again",
  });
  const text = `${base} Observed at this point: ${facts.join("; ")}.`;
  return { text, facts };
}

function pressureOf(prefixTokens: number, windowTokens: number): number {
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return 1;
  return prefixTokens / windowTokens;
}

function protectedIds(request: EvictionRequest): Set<string> {
  const kept = new Set<string>(request.openPairImageIds ?? []);
  const newestThree = [...request.images].sort((a, b) => b.order - a.order).slice(0, 3);
  for (const image of newestThree) kept.add(image.id);
  for (const image of request.images) {
    if (image.turnIndex === request.newestUserTurnIndex) kept.add(image.id);
  }
  return kept;
}

/**
 * Decide one eviction event. Pure except for the epoch store: the store is a
 * guard, so an admitted event is recorded exactly once.
 */
export function planImageEviction(
  request: EvictionRequest,
  store: EvictionEpochStore,
  now = "1970-01-01T00:00:00.000Z",
): EvictionDecision {
  const window = request.window;
  const windowTokens = window?.tokens;
  const familyCap = request.familyCapPx ?? 1568;
  const priced = request.images.map((image) => ({
    image,
    tokens: imageTokenCost(image.width, image.height, familyCap),
  }));
  const observedTokens = priced.reduce((sum, entry) => sum + entry.tokens, 0);
  const { threshold, basis } = imageTokenThreshold(window);

  const countTrigger = request.images.length > IMAGE_COUNT_LIMIT;
  const tokenTrigger = observedTokens >= threshold;
  if (!countTrigger && !tokenTrigger) {
    return { status: "none", reason: "below-threshold", epochClass: request.epochClass };
  }

  const trigger: EvictionTrigger = countTrigger
    ? { kind: "count", basis, threshold: IMAGE_COUNT_LIMIT, observed: request.images.length }
    : { kind: "tokens", basis, threshold, observed: observedTokens };

  // The guard needs a denominator even when the trigger is the floor: L9 says
  // use the labeled fallback, and the ledger still records `basis: "floor"`.
  const pressure = pressureOf(request.prefixTokens, windowTokens ?? FALLBACK_CONTEXT_LIMIT);
  const breakEven = BREAK_EVEN_BASE / (BREAK_EVEN_BASE + Math.max(0, request.requestsRemaining));
  const guardBase = {
    pressure,
    breakEven,
    requestsRemaining: request.requestsRemaining,
  };

  const kept = protectedIds(request);
  const eligible = priced
    .filter((entry) => !kept.has(entry.image.id))
    .sort((a, b) => a.image.order - b.image.order);

  const countNeeded = countTrigger ? request.images.length - IMAGE_COUNT_LIMIT : 0;
  const freedTarget = FREED_SHARE_TARGET.min * request.prefixTokens;
  const chosen: Array<{ image: EvictionImage; tokens: number }> = [];
  let freed = 0;
  for (const entry of eligible) {
    // A count event is the smallest change that makes the prompt legal; a
    // token event targets the frozen freed-share band.
    if (countTrigger ? chosen.length >= countNeeded : freed >= freedTarget) break;
    chosen.push(entry);
    freed += entry.tokens;
  }

  if (countTrigger && chosen.length < countNeeded) {
    return {
      status: "none",
      reason: "nothing-eligible",
      hardLimit: true,
      trigger,
      guard: { ...guardBase, freedShare: freed / request.prefixTokens },
      epochClass: request.epochClass,
    };
  }
  if (chosen.length === 0) {
    return {
      status: "none",
      reason: "nothing-eligible",
      hardLimit: countTrigger,
      trigger,
      guard: { ...guardBase, freedShare: 0 },
      epochClass: request.epochClass,
    };
  }
  // The 20-image limit is a provider correctness bound, not a cache trade:
  // when it fires the event is mandatory and the economic gates are recorded
  // but not applied. A token-trigger event has to clear both.
  if (!countTrigger && pressure < PRESSURE_BAND.min) {
    return {
      status: "none",
      reason: "below-pressure-band",
      trigger,
      guard: { ...guardBase, freedShare: freed / request.prefixTokens },
      epochClass: request.epochClass,
    };
  }

  const freedShare = request.prefixTokens > 0 ? freed / request.prefixTokens : 0;
  const guard: EvictionGuard = { ...guardBase, freedShare };
  if (!countTrigger && freedShare < breakEven) {
    return {
      status: "none",
      reason: "break-even",
      hardLimit: countTrigger,
      trigger,
      guard,
      epochClass: request.epochClass,
    };
  }
  if (store.has(request.epochKey)) {
    return {
      status: "none",
      reason: "epoch",
      hardLimit: countTrigger,
      trigger,
      guard,
      epochClass: request.epochClass,
    };
  }

  const evicted = chosen.map((entry) => ({
    id: entry.image.id,
    tokens: entry.tokens,
    stub: evictionStub(entry.image, entry.tokens, request.evictedAt),
  }));
  store.record(request.epochKey, request.epochClass, now);

  const remainingImageTokens = observedTokens - freed;
  return {
    status: "evict",
    trigger,
    evicted,
    freedImageTokens: freed,
    remainingImageTokens,
    triggerCleared: countTrigger ? request.images.length - chosen.length <= IMAGE_COUNT_LIMIT : remainingImageTokens < threshold,
    guard,
    epochClass: request.epochClass,
    ledger: {
      evictedImages: evicted.length,
      freedImageTokens: freed,
      triggerBasis: basis,
      epochClass: request.epochClass,
      guard,
    },
    stubText: evicted.map((entry) => entry.stub.text).join("\n"),
  };
}
