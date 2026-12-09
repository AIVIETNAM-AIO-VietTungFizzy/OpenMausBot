// Step 3 offline regressions for confirmed Model Adapter defects MA09, MA10 and MA11.
// No live inference: fetch is stubbed with a deterministic SSE reply, never a model.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAIChatRuntime, localQueueNeeded } from "./openai-chat.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { ChatProtocolError } from "./openai-chat-protocol.ts";
import { errorCategory } from "../workload/scheduler.ts";

const API = "http://127.0.0.1:11434/v1";
const SSE = [
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\n`,
  "data: [DONE]\n\n",
].join("");
const workload = () => ({ workloadClass: "interactive" as const, source: "person-turn" as const, requestId: `step3-${Math.random()}` });

const options = () => ({
  input: { instanceId: "step3-fixture" as never, displayName: "Step 3 fixture", environment: {}, enabled: true, config: {} },
  driverKind: "openai-compat",
  apiKey: "fixture-key",
  apiUrl: API,
  models: () => ({ default: "fixture-model", options: [{ id: "fixture-model", label: "fixture" }] }),
  requestBody: () => ({ model: "fixture-model", messages: [], stream: true }),
  httpErrorLabel: "upstream",
  missingKeyError: "missing key",
  unavailableReason: "unavailable",
  timeoutMs: 3000,
  nativeLog: { source: "step3-regression", outgoing: () => ({}), incoming: () => ({}) },
  localModel: true,
  localQueue: true,
});

afterEach(() => vi.unstubAllGlobals());

describe("MA11 — local queue slot lifecycle", () => {
  it("does not wedge the local queue when admission rejects before inference", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const failing = createOpenAIChatRuntime({ ...options(), admission: async () => { throw new Error("admission rejected"); } });
    const failingEvents: RuntimeEvent[] = [];
    failing.adapter.onEvent((event) => failingEvents.push(event));
    await failing.adapter.sendTurn({ threadId: "failing", text: "hi", model: "fixture-model", workload: workload() });
    await vi.waitFor(() => {
      if (!failingEvents.some((e) => e.type === "turn.completed")) throw new Error("failing turn did not complete");
    });
    expect(failingEvents.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });

    // Same apiUrl origin: a leaked slot would block this request forever.
    const next = createOpenAIChatRuntime(options());
    const nextEvents: RuntimeEvent[] = [];
    next.adapter.onEvent((event) => nextEvents.push(event));
    await next.adapter.sendTurn({ threadId: "next", text: "hi", model: "fixture-model", workload: workload() });
    await vi.waitFor(() => {
      if (!nextEvents.some((e) => e.type === "turn.completed")) throw new Error("local queue slot leaked");
    }, { timeout: 2000 });
    expect(nextEvents.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });
});

describe("MA10 — one admission authority for Ollama", () => {
  it("does not add the adapter's local queue when the scheduler admitted the request", () => {
    expect(localQueueNeeded(true, true)).toBe(false);
  });
  it("keeps the local queue as the fallback when no scheduler admitted the request", () => {
    expect(localQueueNeeded(true, false)).toBe(true);
    expect(localQueueNeeded(false, false)).toBe(false);
  });
});

describe("MA04 — inline thinking is not surfaced as the answer", () => {
  it("strips an inline <think> block from a local non-streaming reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ index: 0, message: { content: "<think>internal reasoning</think>\nREADY" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    }), { headers: { "content-type": "application/json" } })));
    const inst = createOpenAIChatRuntime({ ...options(), localQueue: false, requestBody: () => ({ model: "fixture-model", messages: [], stream: false }) });
    expect(inst.generateText).toBeTypeOf("function");
    const text = await inst.generateText!("Reply with READY", { model: "fixture-model", maxOutputTokens: 20 });
    expect(text).toBe("READY");
    expect(text).not.toContain("<think>");
    await inst.dispose();
  });

  it("does not surface a reasoning block truncated before </think>", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ index: 0, message: { content: "<think>still thinking, no answer yet" }, finish_reason: "length" }],
      usage: { prompt_tokens: 3, completion_tokens: 6 },
    }), { headers: { "content-type": "application/json" } })));
    const inst = createOpenAIChatRuntime({ ...options(), localQueue: false, requestBody: () => ({ model: "fixture-model", messages: [], stream: false }) });
    const text = await inst.generateText!("Reply", { model: "fixture-model", maxOutputTokens: 20 });
    expect(text).toBe("");
    await inst.dispose();
  });
});

describe("MA09 — protocol error attribution", () => {
  it("classifies ChatProtocolError as protocol", () => {
    expect(errorCategory(new ChatProtocolError("bad frame"))).toBe("protocol");
    expect(errorCategory(new Error("generic"))).toBe("Error");
  });
});
