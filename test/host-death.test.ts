import { describe, expect, test } from "bun:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { connect } from "node:net";
import { MuseHarnessAdapter } from "../src/adapter.js";
import type { HarnessEvent } from "../src/contract/index.js";
import { MuseHost, type MuseNotification, type NotificationSink } from "../src/host.js";
import { Journal, argsHash, parseJournalText, type JournalBackend } from "../src/journal.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import {
  LiveSession,
  MuseSessionRegistry,
  storeKey,
  type SessionStore,
} from "../src/session-registry.js";

const STARTED = { "session/start": { session: { sessionId: "native-1", modelId: "muse-spark-1.3" } } };

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

/** A host that records commands and answers from a fixed method -> result map. */
function fakeHost(
  results: Record<string, Record<string, unknown>> = {},
  grants: readonly string[] = [],
): { host: SessionHost; commands: RecordedCommand[] } {
  const commands: RecordedCommand[] = [];
  let counter = 0;
  const host: SessionHost = {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: async (method: string, params: Record<string, unknown>) => {
        commands.push({ method, params });
        return results[method] ?? {};
      },
    },
    registerSink: () => {},
    unregisterSink: () => {},
    grantedCapabilities: () => grants,
  };
  return { host, commands };
}

/** Collect every event the session emits until its bus closes. */
async function collect(session: MuseHarnessSession): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of session.subscribe()) events.push(event);
  return events;
}

/** Whether anything accepts a TCP connection at this bridge URL. */
function listening(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port) });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * A `MuseHost` with no child process, for the exit-reporting guard.
 *
 * The constructor is private and a real spawn needs credentials, but the guard
 * under test is `startRouting`'s subscription to `exited` plus `close`'s
 * ordering, so the fields those two touch are all this needs.
 */
function bareHost(options: {
  exited: Promise<unknown>;
  closed?: Promise<void>;
  onExit?: (reason: string) => void;
  child?: { close?: () => Promise<unknown> };
}): MuseHost {
  const sink: NotificationSink = {
    sessionId: "native-1",
    handleNotification: () => {},
    handleHostExit: (reason) => options.onExit?.(reason ?? "exited"),
  };
  let resolveGone = (_reason: string) => {};
  const gone = new Promise<string>((resolve) => {
    resolveGone = resolve;
  });
  const bare = Object.create(MuseHost.prototype) as MuseHost;
  Object.assign(bare as unknown as Record<string, unknown>, {
    connection: {
      onNotification: () => {},
      onServerRequest: () => {},
      close: async () => {},
      closed: options.closed ?? new Promise<void>(() => {}),
    },
    initializeResult: {},
    fingerprintWarning: undefined,
    exited: options.exited,
    gone,
    resolveGone,
    // The reap arm needs a child; the default one is a no-op, so a test that
    // does not care whether `close` was called still runs the same path.
    child: options.child ?? { close: async () => undefined },
    sinks: new Map([[sink.sessionId, sink]]),
    closed: false,
  });
  (bare as unknown as { startRouting(): void }).startRouting();
  return bare;
}

describe("a host that dies mid-session", () => {
  test("a clean close is not reported as a crash", async () => {
    let resolveExit = () => {};
    const exited = new Promise((resolve) => {
      resolveExit = () => resolve({});
    });
    const reported: string[] = [];
    const host = bareHost({ exited, onExit: (reason) => reported.push(reason) });

    // `close` sets `closed` before the connection closes, and only then does
    // the child exit, so an intentional shutdown must find the guard set.
    await host.close();
    resolveExit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reported).toEqual([]);
  });

  test("a crash is reported to the registered sessions", async () => {
    let resolveExit = () => {};
    const exited = new Promise((resolve) => {
      resolveExit = () => resolve({});
    });
    const reported: string[] = [];
    bareHost({ exited, onExit: (reason) => reported.push(reason) });

    resolveExit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reported).toEqual(["exited"]);
  });

  test("a transport EOF is reported while the process is still alive", async () => {
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const reported: string[] = [];
    const host = bareHost({
      // The hung-host shape: the process never exits, only its stdout ends.
      exited: new Promise(() => {}),
      closed,
      onExit: (reason) => reported.push(reason),
    });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(reported).toEqual(["transportEof"]);
    expect(await host.gone).toBe("transportEof");
  });

  test("a transport EOF closes the process it can no longer talk to", async () => {
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    let closes = 0;
    bareHost({
      exited: new Promise(() => {}),
      closed,
      child: {
        close: async () => {
          closes += 1;
          return {};
        },
      },
    });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(closes).toBe(1);
  });

  test("a real exit does not close a process that already ended", async () => {
    let resolveExit = (_value: unknown) => {};
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    let closes = 0;
    bareHost({
      exited,
      child: {
        close: async () => {
          closes += 1;
          return {};
        },
      },
    });

    resolveExit({});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(closes).toBe(0);
  });

  test("a later real exit does not report the death twice", async () => {
    let resolveClosed = () => {};
    let resolveExit = (_value: unknown) => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const reported: string[] = [];
    bareHost({ exited, closed, onExit: (reason) => reported.push(reason) });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveExit({});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(reported).toEqual(["transportEof"]);
  });
  test("its running turn is retired instead of left waiting", async () => {
    const { host, commands } = fakeHost(STARTED);
    const session = await MuseHarnessSession.create(host, { sessionId: "oc", cwd: "/tmp" });
    const events = collect(session);
    session.handleNotification({
      method: "turn/started",
      params: { turnId: "t1", sessionId: "native-1" },
    } as MuseNotification);
    expect(session.hostExited).toBe(false);

    session.handleHostExit();
    const emitted = await events;

    expect(session.hostExited).toBe(true);
    const terminal = emitted.find(
      (event): event is Extract<HarnessEvent, { type: "turn.terminal" }> =>
        event.type === "turn.terminal",
    );
    expect(terminal?.turn.status).toBe("failed");
    expect(terminal?.failure?.code).toBe("event_stream_failed");
    // A dead host cannot be asked to leave the session.
    expect(commands.some((entry) => entry.method === "session/leave")).toBe(false);
  });

  test("a transport EOF fails the turn as retryable, without claiming the exit", async () => {
    const { host, commands } = fakeHost(STARTED);
    const session = await MuseHarnessSession.create(host, { sessionId: "oc", cwd: "/tmp" });
    const events = collect(session);
    session.handleNotification({
      method: "turn/started",
      params: { turnId: "t1", sessionId: "native-1" },
    } as MuseNotification);

    session.handleHostExit("transportEof");
    const emitted = await events;
    const terminal = emitted.find(
      (event): event is Extract<HarnessEvent, { type: "turn.terminal" }> =>
        event.type === "turn.terminal",
    );

    expect(terminal?.turn.status).toBe("failed");
    expect(terminal?.failure?.retryable).toBe(true);
    expect(terminal?.failure?.message).not.toContain("exited");
    expect(commands.some((entry) => entry.method === "session/leave")).toBe(false);
  });

  test("closing on the death path still tears down the bridge socket", async () => {
    const { host, commands } = fakeHost(STARTED, ["sessionMcp"]);
    const session = await MuseHarnessSession.create(host, {
      sessionId: "oc",
      cwd: "/tmp",
      toolBridge: {
        listTools: () => [],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
      },
    });
    const started = commands.find((entry) => entry.method === "session/start");
    const config = started?.params.config as
      | { mcpServers?: Record<string, { url: string }> }
      | undefined;
    const url = Object.values(config?.mcpServers ?? {})[0]?.url;
    expect(url).toBeDefined();
    expect(await listening(url!)).toBe(true);

    session.handleHostExit();
    // `close()` is started, not awaited, by the death path.
    for (let attempt = 0; attempt < 50 && (await listening(url!)); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await listening(url!)).toBe(false);
  });

  test("the adapter spawns a new host after a crash", async () => {
    const original = MuseHost.spawn;
    let spawns = 0;
    let exit = (_value: unknown) => {};
    const firstExit = new Promise((resolve) => {
      exit = resolve;
    });
    const hosts: Array<{ commands: RecordedCommand[] }> = [];
    MuseHost.spawn = (async () => {
      const fake = fakeHost(STARTED);
      spawns += 1;
      hosts.push({ commands: fake.commands });
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        exited: spawns === 1 ? firstExit : new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        const first = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(1);
        exit({});
        await new Promise((resolve) => setTimeout(resolve, 10));

        const second = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(2);
        expect(second).not.toBe(first);
        expect(hosts[1]?.commands.some((entry) => entry.method === "session/start")).toBe(true);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("the adapter drops a host whose transport died but whose process lives", async () => {
    const original = MuseHost.spawn;
    let spawns = 0;
    let gone = (_reason: string) => {};
    const firstGone = new Promise<string>((resolve) => {
      gone = resolve;
    });
    MuseHost.spawn = (async () => {
      const fake = fakeHost(STARTED);
      spawns += 1;
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        // The process never exits: only the transport is gone.
        exited: new Promise(() => {}),
        gone: spawns === 1 ? firstGone : new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(1);
        gone("transportEof");
        await new Promise((resolve) => setTimeout(resolve, 10));

        await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(2);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("a rejected spawn is retried, not cached forever", async () => {
    const original = MuseHost.spawn;
    let attempts = 0;
    MuseHost.spawn = (async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("spawn failed");
      const fake = fakeHost(STARTED);
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        exited: new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        await expect(adapter.openSession({ sessionId: "oc", cwd: "/tmp" })).rejects.toThrow(
          "spawn failed",
        );
        const session = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(session.nativeSessionId).toBe("native-1");
        expect(attempts).toBe(2);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("a dead session is replaced and reopened with its stored id", async () => {
    const map = new Map<string, string>();
    const store: SessionStore = {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, value);
      },
    };
    const opened: Array<Record<string, unknown>> = [];
    let counter = 0;
    const adapter = {
      listModels: async () => [],
      openSession: async (input: Record<string, unknown>) => {
        opened.push(input);
        counter += 1;
        const fake = fakeHost({
          "session/start": {
            session: { sessionId: `native-${counter}`, modelId: "muse-spark-1.3" },
          },
        });
        return MuseHarnessSession.create(fake.host, {
          sessionId: input.sessionId as string,
          cwd: input.cwd as string,
        });
      },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter, store);
    try {
      const first = await registry.get("oc", "/tmp");
      expect(map.get(storeKey("oc"))).toBe("native-1");

      // The host dies under it; the registry must not hand this back.
      const muse = first.muse as MuseHarnessSession;
      muse.handleHostExit();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const second = await registry.get("oc", "/tmp");
      expect(second).not.toBe(first);
      expect(opened[1]?.resumeSessionId).toBe("native-1");
      expect(second.muse.nativeSessionId).toBe("native-2");
    } finally {
      await registry.closeAll();
    }
  });
});

/** An in-memory journal file, with injectable write/fsync failures. */
class MemoryJournalBackend implements JournalBackend {
  text = "";
  readonly appends: Array<{ line: string; durable: boolean }> = [];
  onAppend: ((line: string, durable: boolean) => void) | undefined;
  fail: ((line: string, durable: boolean) => boolean) | undefined;

  append(line: string, durable: boolean): void {
    if (this.fail?.(line, durable) === true) throw new Error("journal write failed");
    this.onAppend?.(line, durable);
    this.appends.push({ line, durable });
    this.text += line;
  }

  read(): string {
    return this.text;
  }
}

function journalFor(sessionID: string, backend: MemoryJournalBackend): Journal {
  return new Journal(sessionID, backend);
}

function liveWithJournal(sessionID: string, journal: Journal): LiveSession {
  const { host } = fakeHost();
  const session = MuseHarnessSession.fromNativeSession(
    host,
    { sessionId: sessionID, cwd: "/tmp" },
    "native-journal",
  );
  return new LiveSession(sessionID, session, { current: [] }, "", false, true, false, journal);
}

function captureParts(): {
  parts: LanguageModelV3StreamPart[];
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
} {
  const parts: LanguageModelV3StreamPart[] = [];
  const controller = {
    enqueue: (part: LanguageModelV3StreamPart) => parts.push(part),
    close: () => {},
  } as unknown as ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  return { parts, controller };
}

describe("the tool-call durability journal", () => {
  test("INTENT is durable before the tool-call part is enqueued", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-order", backend);
    const live = liveWithJournal("oc-journal-order", journal);
    const { parts, controller } = captureParts();
    const order: string[] = [];
    backend.onAppend = (line) => {
      const phase = (JSON.parse(line) as { phase: string }).phase;
      order.push(phase);
      // Nothing has been enqueued when the INTENT hits the file.
      if (phase === "INTENT") {
        expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      }
    };
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "tc-order", toolName: "lookup", input: { q: "x" } });
      expect(order).toEqual(["INTENT", "ARMED"]);
      expect(backend.appends.map((entry) => entry.durable)).toEqual([true, false]);
      expect(parts.some((part) => part.type === "tool-call")).toBe(true);
    } finally {
      await live.close();
    }
  });

  test("a failing journal write refuses the dispatch", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-fail", backend);
    const live = liveWithJournal("oc-journal-fail", journal);
    const { parts, controller } = captureParts();
    backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "INTENT";
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      // The bridge parks the call before it reaches `emitToolCall`.
      live.pending.set("tc-fail", {
        id: "tc-fail",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      expect(() =>
        live.emitToolCall({ toolCallId: "tc-fail", toolName: "lookup", input: { q: "x" } }),
      ).toThrow("journal write failed");
      expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      expect(backend.appends).toHaveLength(0);
      // A refused dispatch is not left parked.
      expect(live.pendingCount()).toBe(0);
    } finally {
      await live.close();
    }
  });

  test("a crash after INTENT leaves the call unresolved", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-crash", backend);
    const live = liveWithJournal("oc-journal-crash", journal);
    const { parts, controller } = captureParts();
    // The ARMED mark fails, which is what a process dying after the durable
    // INTENT looks like from the file's side. The dispatch still happened.
    backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "ARMED";
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "tc-crash", toolName: "lookup", input: { q: "x" } });
      expect(parts.some((part) => part.type === "tool-call")).toBe(true);
      const reopened = journalFor("oc-journal-crash", backend);
      expect(reopened.read().rows.map((row) => row.phase)).toEqual(["INTENT"]);
      expect(reopened.unresolved().map((call) => call.toolCallId)).toEqual(["tc-crash"]);
    } finally {
      await live.close();
    }
  });

  test("a torn last line is skipped and flagged, not read as a call", () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-torn", backend);
    const call = journal.intent({ toolCallId: "tc-torn", tool: "lookup", input: {}, turn: null });
    const torn = parseJournalText(`${backend.read()}{"v":1,"id":"half-written"`, "oc-journal-torn");
    expect(torn.torn).toBe(true);
    expect(torn.rows).toHaveLength(1);
    expect(torn.unresolved.map((entry) => entry.id)).toEqual([call.id]);
    expect(torn.invalid).toBe(0);
  });

  test("an fsync error leaves the phase not DONE and surfaces", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-fsync", backend);
    const live = liveWithJournal("oc-journal-fsync", journal);
    try {
      live.pending.set("tc-fsync", {
        id: "tc-fsync",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      live.emitToolCall({ toolCallId: "tc-fsync", toolName: "lookup", input: {} });
      backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "DONE";
      expect(() =>
        live.resolvePending("tc-fsync", { content: [], isError: false }),
      ).toThrow("journal write failed");
      const read = journalFor("oc-journal-fsync", backend).read();
      expect(read.rows.at(-1)?.phase).toBe("ARMED");
      expect(read.unresolved).toHaveLength(1);
      // The parked promise was not resolved behind the failed record.
      expect(live.pendingCount()).toBe(1);
    } finally {
      await live.close();
    }
  });

  test("two calls with the same provider id get distinct minted ids", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-dup", backend);
    const live = liveWithJournal("oc-journal-dup", journal);
    const { controller } = captureParts();
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "same-id", toolName: "lookup", input: { q: "one" } });
      live.emitToolCall({ toolCallId: "same-id", toolName: "lookup", input: { q: "two" } });
      const intents = journal
        .read()
        .rows.filter((row) => row.phase === "INTENT" && row.toolCallId === "same-id");
      expect(intents).toHaveLength(2);
      expect(new Set(intents.map((row) => row.id)).size).toBe(2);
      expect(journal.unresolved()).toHaveLength(2);
    } finally {
      await live.close();
    }
  });

  test("the journal bytes carry no raw arguments or tool output", async () => {
    const argumentSecret = "ARG-SECRET-7b1f";
    const outputSecret = "OUTPUT-SECRET-2a4c";
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-bytes", backend);
    const live = liveWithJournal("oc-journal-bytes", journal);
    try {
      live.pending.set("tc-bytes", {
        id: "tc-bytes",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      live.emitToolCall({
        toolCallId: "tc-bytes",
        toolName: "lookup",
        input: { token: argumentSecret },
      });
      live.resolvePending("tc-bytes", {
        content: [{ type: "text", text: outputSecret }],
        isError: false,
      });
      const bytes = backend.read();
      expect(bytes.includes(argumentSecret)).toBe(false);
      expect(bytes.includes(outputSecret)).toBe(false);
      const first = JSON.parse(bytes.split("\n")[0] ?? "") as Record<string, unknown>;
      expect(first.argsHash).toBe(argsHash({ token: argumentSecret }));
      expect(first.argsHash).toMatch(/^[0-9a-f]{64}$/);
      expect(first).not.toHaveProperty("input");
      expect(first).not.toHaveProperty("output");
      expect(journal.read().rows.map((row) => row.phase)).toEqual(["INTENT", "ARMED", "DONE"]);
    } finally {
      await live.close();
    }
  });
});
