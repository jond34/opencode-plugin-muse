import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileEvictionEpochStore,
  IMAGE_COUNT_LIMIT,
  IMAGE_TOKEN_FLOOR,
  MemoryEvictionEpochStore,
  evictionStub,
  imageTokenCost,
  imageTokenThreshold,
  planImageEviction,
  type EvictionImage,
  type EvictionRequest,
} from "../src/image-eviction.js";

/**
 * T9b decision matrix. Every case is offline: no provider, no ledger, no
 * request path. Dimensions are chosen so `⌈w/28⌉·⌈h/28⌉` is exact:
 * 1,400×700 is 50×25 = 1,250 tokens, 700×700 is 625, 1,568×1,568 is 3,136.
 */

function image(overrides: Partial<EvictionImage> & { id: string; order: number }): EvictionImage {
  return {
    turnIndex: 2,
    width: 1400,
    height: 700,
    mediaType: "image/png",
    ...overrides,
  };
}

function images(count: number, width = 1400, height = 700): EvictionImage[] {
  return Array.from({ length: count }, (_, index) =>
    image({ id: `img-${index}`, order: index, width, height }),
  );
}

function request(overrides: Partial<EvictionRequest> = {}): EvictionRequest {
  return {
    images: images(10),
    window: { tokens: 128_000, source: "host" },
    prefixTokens: 80_000,
    requestsRemaining: 120,
    epochKey: "epoch-a",
    epochClass: "5m",
    newestUserTurnIndex: 99,
    evictedAt: "2026-11-28T10:00:00.000Z",
    ...overrides,
  };
}

describe("image token price", () => {
  test("prices 28-pixel patches after the family cap", () => {
    expect(imageTokenCost(1400, 700)).toBe(1_250);
    expect(imageTokenCost(700, 700)).toBe(625);
    expect(imageTokenCost(1568, 1568)).toBe(3_136);
    // 3,136 is the cap: a 4,000-pixel image is scaled before pricing.
    expect(imageTokenCost(4000, 4000, 1568)).toBe(3_136);
    expect(imageTokenCost(4000, 4000, 2576)).toBe(8_464);
    expect(imageTokenCost(0, 700)).toBe(0);
    expect(imageTokenCost(Number.NaN, 700)).toBe(0);
  });

  test("a known window uses the larger of 5% and the floor; unknown is a floor", () => {
    expect(imageTokenThreshold({ tokens: 128_000, source: "host" })).toEqual({
      threshold: IMAGE_TOKEN_FLOOR,
      basis: "host",
    });
    expect(imageTokenThreshold({ tokens: 1_000_000, source: "prior" })).toEqual({
      threshold: 50_000,
      basis: "prior",
    });
    expect(imageTokenThreshold(undefined)).toEqual({
      threshold: IMAGE_TOKEN_FLOOR,
      basis: "floor",
    });
  });
});

describe("T9b eviction matrix", () => {
  test("B1: 20 images with the token trigger unmet produce no event", () => {
    const decision = planImageEviction(
      request({ images: images(10, 700, 700) }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("none");
    expect(decision.reason).toBe("below-threshold");
    expect(decision.evicted).toBeUndefined();
  });

  test("B2: 21 images evict the oldest whole image until the count is legal", () => {
    const store = new MemoryEvictionEpochStore();
    const decision = planImageEviction(
      request({ images: images(21, 700, 700), epochKey: "count" }),
      store,
    );
    expect(decision.status).toBe("evict");
    expect(decision.trigger?.kind).toBe("count");
    expect(decision.evicted?.map((entry) => entry.id)).toEqual(["img-0"]);
    expect(decision.evicted?.[0]?.tokens).toBe(625);
    expect(decision.remainingImageTokens).toBe(20 * 625);
    expect(decision.triggerCleared).toBe(true);
    expect(decision.ledger).toEqual({
      evictedImages: 1,
      freedImageTokens: 625,
      triggerBasis: "host",
      epochClass: "5m",
      guard: { pressure: 0.625, breakEven: 12.5 / 132.5, freedShare: 625 / 80_000, requestsRemaining: 120 },
    });
    expect(store.has("count")).toBe(true);
  });

  test("B3: the token trigger admits at the boundary and not one token below", () => {
    const atThreshold = planImageEviction(
      request({ images: images(10), epochKey: "T" }),
      new MemoryEvictionEpochStore(),
    );
    expect(atThreshold.trigger?.observed).toBe(12_500);
    expect(atThreshold.trigger?.threshold).toBe(12_500);
    expect(atThreshold.status).toBe("evict");

    const below = planImageEviction(
      request({
        images: [...images(9), image({ id: "small", order: 9, width: 112, height: 112 })],
        epochKey: "T-1",
      }),
      new MemoryEvictionEpochStore(),
    );
    expect(below.status).toBe("none");
    expect(below.reason).toBe("below-threshold");
  });

  test("B4: freed share below the break-even line refuses the event", () => {
    const decision = planImageEviction(
      request({ images: images(10), requestsRemaining: 0, epochKey: "break-even" }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("none");
    expect(decision.reason).toBe("break-even");
    expect(decision.guard?.breakEven).toBe(1);
    expect(decision.guard?.freedShare).toBeLessThan(1);
  });

  test("B5: a second trigger inside the same epoch is refused", () => {
    const store = new MemoryEvictionEpochStore();
    const first = planImageEviction(request({ epochKey: "same" }), store);
    expect(first.status).toBe("evict");

    const second = planImageEviction(request({ epochKey: "same" }), store);
    expect(second.status).toBe("none");
    expect(second.reason).toBe("epoch");
  });

  test("B6: a new epoch admits one new event", () => {
    const store = new MemoryEvictionEpochStore();
    expect(planImageEviction(request({ epochKey: "e1" }), store).status).toBe("evict");
    expect(planImageEviction(request({ epochKey: "e2", epochClass: "30m" }), store).status).toBe(
      "evict",
    );
  });

  test("B7: an open tool pair is preserved and the next-oldest image goes", () => {
    const decision = planImageEviction(
      request({ images: images(13), openPairImageIds: ["img-0"], epochKey: "pair" }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("evict");
    const ids = decision.evicted?.map((entry) => entry.id) ?? [];
    expect(ids).not.toContain("img-0");
    expect(ids).toContain("img-1");
  });

  test("B8: an image in the newest user turn survives even when it is the oldest", () => {
    const decision = planImageEviction(
      request({
        images: images(13).map((entry) =>
          entry.id === "img-0" ? { ...entry, turnIndex: 0 } : entry,
        ),
        newestUserTurnIndex: 0,
        epochKey: "newest-turn",
      }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("evict");
    expect(decision.evicted?.map((entry) => entry.id)).not.toContain("img-0");
  });

  test("B9: an unknown window fires on the floor and says so", () => {
    const decision = planImageEviction(
      request({ images: images(13), window: undefined, epochKey: "floor" }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("evict");
    expect(decision.trigger?.basis).toBe("floor");
    expect(decision.trigger?.threshold).toBe(IMAGE_TOKEN_FLOOR);
  });

  test("B10: the stub carries observed facts and never invents OCR", () => {
    const observed = image({
      id: "shot",
      order: 0,
      width: 1920,
      height: 1080,
      mediaType: "image/jpeg",
      timestamp: "2026-11-28T09:59:00.000Z",
      toolName: "screenshot",
      url: "https://example.test/shot.png",
      altText: "settings dialog",
    });
    const stub = evictionStub(observed, 2_688);
    expect(stub.text).toContain("[omitted: the image");
    expect(stub.text).toContain("1920×1080 image/jpeg");
    expect(stub.text).toContain("2026-11-28T09:59:00.000Z");
    expect(stub.text).toContain("from tool screenshot");
    expect(stub.text).toContain("https://example.test/shot.png");
    expect(stub.text).toContain("alt text \"settings dialog\"");
    expect(stub.text).not.toContain("OCR");

    const withOcr = evictionStub(
      { ...observed, ocrExcerpt: "Save" },
      2_688,
    );
    expect(withOcr.text).toContain("stored OCR excerpt \"Save\"");
  });

  test("B11: epoch state survives a restart and still blocks a duplicate", () => {
    const directory = mkdtempSync(join(tmpdir(), "muse-evict-"));
    const path = join(directory, "epochs.json");
    try {
      const first = planImageEviction(
        request({ epochKey: "restart", epochClass: "1h" }),
        new FileEvictionEpochStore(path),
      );
      expect(first.status).toBe("evict");
      expect(JSON.parse(readFileSync(path, "utf8")).events.restart.epochClass).toBe("1h");

      const second = planImageEviction(
        request({ epochKey: "restart", epochClass: "1h" }),
        new FileEvictionEpochStore(path),
      );
      expect(second.status).toBe("none");
      expect(second.reason).toBe("epoch");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("B12: eviction is whole-image only, even across one turn", () => {
    const many = images(13).map((entry) =>
      entry.order === 5 || entry.order === 6 ? { ...entry, turnIndex: 4 } : entry,
    );
    const decision = planImageEviction(
      request({ images: many, epochKey: "whole" }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("evict");
    for (const entry of decision.evicted ?? []) {
      expect(entry.tokens).toBe(1_250);
      expect(entry.stub.facts.some((fact) => fact.includes("1400×700"))).toBe(true);
    }
    const ids = decision.evicted?.map((entry) => entry.id) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("a refused mandatory count event reports the hard limit", () => {
    // 21 images, but the newest user turn protects every one of them, so the
    // mandatory count eviction has no eligible image.
    const protectedImages = images(21, 700, 700).map((entry) => ({
      ...entry,
      turnIndex: 0,
    }));
    const decision = planImageEviction(
      request({
        images: protectedImages,
        newestUserTurnIndex: 0,
        epochKey: "hard",
      }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("none");
    expect(decision.reason).toBe("nothing-eligible");
    expect(decision.hardLimit).toBe(true);
    expect(decision.trigger?.kind).toBe("count");
  });

  test("below the pressure band the event waits", () => {
    const decision = planImageEviction(
      request({ prefixTokens: 40_000, epochKey: "early" }),
      new MemoryEvictionEpochStore(),
    );
    expect(decision.status).toBe("none");
    expect(decision.reason).toBe("below-pressure-band");
    expect(decision.guard?.pressure).toBeCloseTo(0.3125, 4);
  });
});

describe("epoch store", () => {
  test("a corrupt file is an error, not an empty epoch history", () => {
    const directory = mkdtempSync(join(tmpdir(), "muse-evict-"));
    const path = join(directory, "broken.json");
    try {
      writeFileSync(path, "{not json");
      expect(() => new FileEvictionEpochStore(path).has("x")).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the directory is created on first record", () => {
    const directory = mkdtempSync(join(tmpdir(), "muse-evict-"));
    try {
      const path = join(directory, "nested", "epochs.json");
      const store = new FileEvictionEpochStore(path);
      store.record("k", "5m", "2026-11-28T10:00:00.000Z");
      expect(JSON.parse(readFileSync(path, "utf8")).events.k.at).toBe(
        "2026-11-28T10:00:00.000Z",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the count limit constant is the provider's 20", () => {
    expect(IMAGE_COUNT_LIMIT).toBe(20);
  });
});
