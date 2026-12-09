/**
 * T13 crash/restart child. Spawned only by `test/host-death.test.ts`.
 *
 * It refuses to run unless `MUSE_FAILPOINTS_ALLOW=1`, never starts a real
 * Muse host, and never calls a real external tool. Crash modes announce the
 * exact boundary on stdout and then wait to be SIGKILLed by the parent.
 * Terminal modes report the error and exit. `recover` runs the real
 * `MuseLanguageModel.doStream` recovery path on the shared journal directory.
 */

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { MuseHarnessAdapter } from "../../src/adapter.js";
import {
  FileJournalBackend,
  Journal,
  journalPath,
  openJournal,
  OUTCOME_UNKNOWN_TEXT,
  parseJournalText,
  type JournalBackend,
  type JournalRead,
} from "../../src/journal.js";
import { HEADERS, MuseLanguageModel } from "../../src/language-model.js";
import { MuseHarnessSession, type SessionHost } from "../../src/session.js";
import { LiveSession, MuseSessionRegistry } from "../../src/session-registry.js";

const TOOL = "lookup";
const PROVIDER_ID = "muse_tool_1";
const ARGS = { q: "one" };

const BRIDGE_TOOL = {
  type: "function" as const,
  name: TOOL,
  inputSchema: { type: "object" },
};

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

function emit(prefix: "T13-READY" | "T13-RESULT", payload: Record<string, unknown>): void {
  process.stdout.write(`${prefix} ${JSON.stringify(payload)}\n`);
}

/** Keep the child alive until the parent sends SIGKILL. */
function block(): Promise<never> {
  return new Promise<never>(() => {
    setInterval(() => {}, 1_000);
  });
}

/**
 * Block synchronously so the line that follows the boundary never runs before
 * the parent's SIGKILL. `Atomics.wait` is a sleep, not a spin, and a process
 * death still interrupts it.
 */
function blockSync(): never {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(cell, 0, 0, 60_000);
}

function effectsPath(): string {
  return required("MUSE_T13_EFFECTS");
}

function effectCount(): number {
  try {
    return readFileSync(effectsPath(), "utf8")
      .split("\n")
      .filter((line) => line.length > 0).length;
  } catch {
    return 0;
  }
}

/** The mock external effect. One durable row per simulated call. */
function recordEffect(kind: string): void {
  const path = effectsPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ kind, pid: process.pid, ts: new Date().toISOString() })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fakeHost(results: Record<string, Record<string, unknown>> = {}): {
  host: SessionHost;
  commands: RecordedCommand[];
} {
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
    grantedCapabilities: () => [],
  };
  return { host, commands };
}

function fileSummary(path: string, session: string): {
  read: JournalRead;
  phases: string[];
  ids: string[];
} {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  const read = parseJournalText(text, session);
  return { read, phases: read.rows.map((row) => row.phase), ids: read.rows.map((row) => row.id) };
}

function makeLive(
  sessionID: string,
  journal: Journal,
  onToolCall?: () => void,
): {
  live: LiveSession;
  parts: LanguageModelV3StreamPart[];
} {
  const { host } = fakeHost();
  const muse = MuseHarnessSession.fromNativeSession(
    host,
    { sessionId: sessionID, cwd: "/tmp" },
    "native-t13",
  );
  const parts: LanguageModelV3StreamPart[] = [];
  const controller = {
    enqueue: (part: LanguageModelV3StreamPart) => {
      parts.push(part);
      if (part.type === "tool-call") onToolCall?.();
    },
    close: () => {},
  } as unknown as ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  const live = new LiveSession(sessionID, muse, { current: [] }, "", false, true, false, journal);
  live.setActiveTurn(true, "turn-t13");
  live.attach(controller);
  return { live, parts };
}

function errorShape(error: unknown): { code: string | null; message: string } {
  const shaped = error as NodeJS.ErrnoException;
  return { code: shaped?.code ?? null, message: shaped?.message ?? String(error) };
}

const ENOSPC = (): NodeJS.ErrnoException =>
  Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
const EIO = (): NodeJS.ErrnoException =>
  Object.assign(new Error("input/output error"), { code: "EIO" });

/** A real file backend with one boundary blocked, or one write-error injected. */
function crashBackend(
  path: string,
  sessionID: string,
  boundary: string,
  probe: () => { dispatch: number },
): JournalBackend {
  const inner = new FileJournalBackend(path);
  return {
    append(line, durable) {
      const phase = (JSON.parse(line) as { phase: string }).phase;
      if (boundary === "mid-done" && phase === "DONE") {
        // Half a row, no newline: the next process must drop it as torn and
        // still be able to append a readable row after it.
        const fd = openSync(path, "a", 0o600);
        try {
          writeSync(fd, line.slice(0, Math.max(1, Math.floor(line.length / 2))));
        } finally {
          closeSync(fd);
        }
        const summary = fileSummary(path, sessionID);
        emit("T13-READY", {
          boundary,
          phase: "ARMED",
          dispatch: probe().dispatch,
          effect: effectCount(),
          torn: summary.read.torn,
          invalid: summary.read.invalid,
          tornPhases: summary.phases,
        });
        blockSync();
      }
      if (boundary === "enospc-intent" && phase === "INTENT") throw ENOSPC();
      inner.append(line, durable);
      if (phase === "INTENT" && (boundary === "after-intent" || boundary === "before-handoff")) {
        const summary = fileSummary(path, sessionID);
        emit("T13-READY", {
          boundary,
          phase,
          dispatch: probe().dispatch,
          effect: effectCount(),
          durable,
          torn: summary.read.torn,
        });
        blockSync();
      }
      if (phase === "ARMED" && boundary === "after-armed") {
        const summary = fileSummary(path, sessionID);
        emit("T13-READY", {
          boundary,
          phase,
          dispatch: probe().dispatch,
          effect: effectCount(),
          durable,
          torn: summary.read.torn,
        });
        blockSync();
      }
    },
    read() {
      return inner.read();
    },
  };
}

async function crashMode(): Promise<never> {
  const sessionID = required("MUSE_T13_SESSION");
  const boundary = required("MUSE_T13_BOUNDARY");
  const path = journalPath(sessionID);
  let minted = 0;
  const probe = { dispatch: 0 };
  const backend = crashBackend(path, sessionID, boundary, () => ({
    dispatch: probe.dispatch,
  }));
  const journal = new Journal(sessionID, backend, { mint: () => `call-${++minted}` });
  const { live, parts } = makeLive(sessionID, journal, () => {
    probe.dispatch += 1;
  });
  live.pending.set(PROVIDER_ID, {
    id: PROVIDER_ID,
    name: TOOL,
    input: ARGS,
    resolve: () => {},
    reject: () => {},
  });
  try {
    live.emitToolCall({ toolCallId: PROVIDER_ID, toolName: TOOL, input: ARGS });
  } catch (error) {
    // The enospc-intent mode is the only one that throws here.
    emit("T13-RESULT", {
      mode: "crash",
      boundary,
      error: errorShape(error),
      dispatch: parts.filter((part) => part.type === "tool-call").length,
      pending: live.pendingCount(),
      effect: effectCount(),
      journal: fileSummary(path, sessionID),
    });
    await live.close();
    process.exit(0);
  }
  if (boundary === "mid-call") {
    emit("T13-READY", {
      boundary,
      phase: "ARMED",
      dispatch: probe.dispatch,
      effect: effectCount(),
      inFlight: true,
    });
    return block();
  }
  if (boundary === "after-effect") {
    recordEffect("mock");
    emit("T13-READY", {
      boundary,
      phase: "ARMED",
      dispatch: probe.dispatch,
      effect: effectCount(),
    });
    return block();
  }
  if (boundary === "mid-done") {
    recordEffect("mock");
    // The backend writes half the DONE row and announces the boundary.
    live.resolvePending(PROVIDER_ID, { content: [{ type: "text", text: "mock result" }], isError: false });
    return block();
  }
  // after-intent / before-handoff / after-armed block inside append.
  return block();
}

async function terminalMode(): Promise<void> {
  const sessionID = required("MUSE_T13_SESSION");
  const boundary = required("MUSE_T13_BOUNDARY");
  const path = journalPath(sessionID);
  let fsyncFailures = 0;
  let backend: JournalBackend;
  if (boundary === "enospc-intent") {
    backend = crashBackend(path, sessionID, boundary, () => ({ dispatch: 0, effect: 0 }));
  } else if (boundary === "fsync-eio") {
    backend = new FileJournalBackend(path, () => {
      fsyncFailures += 1;
      throw EIO();
    });
  } else if (boundary === "swallow-fsync") {
    // Negative control: the same failure is caught and ignored. A test oracle
    // must be able to name this report as a false success, not a clean run.
    backend = new FileJournalBackend(path, () => {
      fsyncFailures += 1;
    });
  } else {
    throw new Error(`unknown terminal boundary ${boundary}`);
  }
  let minted = 0;
  const journal = new Journal(sessionID, backend, { mint: () => `call-${++minted}` });
  const { live, parts } = makeLive(sessionID, journal);
  live.pending.set(PROVIDER_ID, {
    id: PROVIDER_ID,
    name: TOOL,
    input: ARGS,
    resolve: () => {},
    reject: () => {},
  });
  let error: { code: string | null; message: string } | null = null;
  emit("T13-READY", { mode: "terminal", boundary, dispatch: 0, effect: effectCount() });
  try {
    live.emitToolCall({ toolCallId: PROVIDER_ID, toolName: TOOL, input: ARGS });
  } catch (caught) {
    error = errorShape(caught);
  }
  emit("T13-RESULT", {
    mode: "terminal",
    boundary,
    error,
    fsyncFailures,
    dispatch: parts.filter((part) => part.type === "tool-call").length,
    pending: live.pendingCount(),
    effect: effectCount(),
    journal: fileSummary(path, sessionID),
  });
  await live.close();
}

async function successMode(): Promise<void> {
  const sessionID = required("MUSE_T13_SESSION");
  const path = journalPath(sessionID);
  let minted = 0;
  const journal = new Journal(sessionID, new FileJournalBackend(path), {
    mint: () => `call-${++minted}`,
  });
  const { live, parts } = makeLive(sessionID, journal);
  live.pending.set(PROVIDER_ID, {
    id: PROVIDER_ID,
    name: TOOL,
    input: ARGS,
    resolve: () => {},
    reject: () => {},
  });
  live.emitToolCall({ toolCallId: PROVIDER_ID, toolName: TOOL, input: ARGS });
  recordEffect("mock");
  live.resolvePending(PROVIDER_ID, {
    content: [{ type: "text", text: "mock result" }],
    isError: false,
  });
  emit("T13-RESULT", {
    mode: "success",
    dispatch: parts.filter((part) => part.type === "tool-call").length,
    effect: effectCount(),
    journal: fileSummary(path, sessionID),
  });
  await live.close();
}

async function concurrentMode(): Promise<void> {
  const sessionID = required("MUSE_T13_SESSION");
  const writer = required("MUSE_T13_WRITER");
  const count = Number(required("MUSE_T13_COUNT"));
  const path = journalPath(sessionID);
  let minted = 0;
  const journal = new Journal(sessionID, new FileJournalBackend(path), {
    mint: () => `${writer}-${++minted}`,
  });
  for (let index = 0; index < count; index += 1) {
    journal.intent({
      toolCallId: `${writer}-tool-${index}`,
      tool: TOOL,
      input: { writer, index },
      turn: null,
    });
  }
  emit("T13-RESULT", { mode: "concurrent", writer, count });
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function recoverMode(): Promise<void> {
  const sessionID = required("MUSE_T13_SESSION");
  const prompt = JSON.parse(required("MUSE_T13_PROMPT")) as LanguageModelV3Prompt;
  const effectsBefore = effectCount();
  const journal = openJournal(sessionID);
  const before = journal.read();
  const hosts: Array<{ commands: RecordedCommand[] }> = [];
  const stored = new Map<string, string>();
  const adapter = {
    listModels: async () => [],
    openSession: async (input: Record<string, unknown>) => {
      const fake = fakeHost({ "turn/start": { turnId: "native-turn" } });
      hosts.push({ commands: fake.commands });
      return MuseHarnessSession.fromNativeSession(
        fake.host,
        { sessionId: input.sessionId as string, cwd: input.cwd as string },
        "native-recovery",
      );
    },
  } as unknown as MuseHarnessAdapter;
  const registry = new MuseSessionRegistry(
    adapter,
    {
      get: async (key) => stored.get(key),
      set: async (key, value) => {
        stored.set(key, value);
      },
    },
    () => journal,
  );
  const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
  const request = {
    prompt,
    tools: [BRIDGE_TOOL],
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: sessionID,
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
  let stream: Awaited<ReturnType<MuseLanguageModel["doStream"]>> | undefined;
  try {
    stream = await model.doStream(request);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = journal.read();
    const start = hosts.at(-1)?.commands.find((entry) => entry.method === "turn/start");
    const input = start?.params.input;
    const text = Array.isArray(input)
      ? input.map((block) => (block as { text?: string }).text ?? "").join("\n")
      : "";
    emit("T13-RESULT", {
      mode: "recover",
      sessionID,
      text,
      unknown: countOccurrences(text, OUTCOME_UNKNOWN_TEXT),
      unknownStatus: text.includes('status="unknown"'),
      okStatus: text.includes('status="ok"'),
      before: {
        rows: before.rows.length,
        unresolved: before.unresolved.length,
        torn: before.torn,
        invalid: before.invalid,
        phases: before.rows.map((row) => row.phase),
      },
      after: {
        rows: after.rows.length,
        unresolved: after.unresolved.length,
        torn: after.torn,
        invalid: after.invalid,
        phases: after.rows.map((row) => row.phase),
        donePrompt: after.rows.filter(
          (row) => row.phase === "DONE" && row.source === "prompt",
        ).length,
        intents: after.rows.filter((row) => row.phase === "INTENT").length,
        armed: after.rows.filter((row) => row.phase === "ARMED").length,
        ids: after.rows.map((row) => row.id),
      },
      effectsBefore,
      effectsAfter: effectCount(),
      pending: 0,
      turnStarts: hosts.reduce(
        (total, entry) => total + entry.commands.filter((command) => command.method === "turn/start").length,
        0,
      ),
    });
  } finally {
    await stream?.stream.cancel().catch(() => undefined);
    await registry.closeAll();
  }
}

async function main(): Promise<void> {
  if (process.env.MUSE_FAILPOINTS_ALLOW !== "1") {
    process.stderr.write("T13 child refused: set MUSE_FAILPOINTS_ALLOW=1\n");
    process.exit(2);
  }
  const mode = required("MUSE_T13_MODE");
  if (mode === "crash") {
    await crashMode();
    return;
  }
  if (mode === "terminal") {
    await terminalMode();
    return;
  }
  if (mode === "success") {
    await successMode();
    return;
  }
  if (mode === "concurrent") {
    await concurrentMode();
    return;
  }
  if (mode === "recover") {
    await recoverMode();
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});

