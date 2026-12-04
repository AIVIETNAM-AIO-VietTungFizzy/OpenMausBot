// Shared-Ollama admission must not fail open while the provider cannot be identified.
// Each test asserts that invariant; without the fail-closed check, the admission tests fail.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { recordEvents } from "../testing/events.ts";
import { resetSchedulersForTests, schedulerSnapshots } from "./registry.ts";

type VersionMode = "ok" | "refuse" | "slow" | "not-ollama";

interface Fake {
  url: string;
  versionMode: VersionMode;
  versionHits: number[];
  chats: Array<{ model: string; marker: string; at: number }>;
  inFlight: number;
  maxInFlight: number;
  release(): void;
  held(): number;
  waitForHeld(count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

const started = Date.now();
const results: Array<Record<string, unknown>> = [];
const sse = (delta: Record<string, unknown>, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

async function fakeProvider(versionMode: VersionMode): Promise<Fake> {
  const waiting: Array<() => void> = [];
  const fake = { versionMode, versionHits: [] as number[], chats: [] as Fake["chats"], inFlight: 0, maxInFlight: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const body: Buffer[] = [];
    req.on("data", (part: Buffer) => body.push(part));
    req.on("end", () => {
      const path = req.url ?? "";
      if (path === "/api/version") {
        fake.versionHits.push(Date.now());
        // "refuse": the connection dies, as through a socat sidecar that is not up yet or a dropped network.
        if (fake.versionMode === "refuse") { req.socket.destroy(); return; }
        if (fake.versionMode === "not-ollama") { res.writeHead(404).end(); return; }
        const answer = () => { if (!res.destroyed) res.end(JSON.stringify({ version: "0.40.15" })); };
        if (fake.versionMode === "slow") { fake.versionMode = "ok"; setTimeout(answer, 2_600); return; }
        answer();
        return;
      }
      if (path === "/api/show") { res.end(JSON.stringify({ parameters: "", model_info: {} })); return; }
      if (path === "/api/ps" || path === "/api/tags") { res.end(JSON.stringify({ models: [] })); return; }
      if (path === "/api/create") { res.end(JSON.stringify({ status: "success" })); return; }
      if (path === "/v1/models") { res.end(JSON.stringify({ data: [] })); return; }
      if (path !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
      const parsed = JSON.parse(Buffer.concat(body).toString("utf8")) as { model: string; messages: Array<{ content: unknown }> };
      const last = parsed.messages.at(-1)?.content;
      fake.chats.push({ model: parsed.model, marker: typeof last === "string" ? last : JSON.stringify(last), at: Date.now() });
      fake.inFlight += 1;
      fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
      res.on("close", () => { fake.inFlight -= 1; });
      waiting.push(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse({ content: "hel" }));
        setTimeout(() => { res.write(sse({ content: "lo" }, "stop")); res.end("data: [DONE]\n\n"); }, 5);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return Object.assign(fake, {
    url: `http://127.0.0.1:${address.port}/v1`,
    release: () => waiting.shift()?.(),
    held: () => waiting.length,
    async waitForHeld(count: number, timeoutMs = 5_000) {
      const t0 = Date.now();
      while (waiting.length < count) {
        if (Date.now() - t0 > timeoutMs) throw new Error(`only ${waiting.length} held`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetSchedulersForTests();
  vi.unstubAllEnvs();
});
afterAll(() => { console.log(`ADMISSION-RESULTS ${JSON.stringify({ elapsedMs: Date.now() - started, results })}`); });

async function setup(versionMode: VersionMode, extraConfig: Record<string, unknown> = {}) {
  vi.stubEnv("OPENMAUS_OLLAMA_SCHEDULER_ENABLED", "1");
  const fake = await fakeProvider(versionMode);
  const inst = await OpenAICompatDriver.create({
    instanceId: "mac-studio-ollama", displayName: "Mac Studio Ollama", enabled: true,
    config: { url: fake.url, apiKeyEnv: "FIXTURE_KEY", model: "qwen3.8:27b", managedModels: ["qwen3.8:27b"], ...extraConfig },
    environment: { FIXTURE_KEY: "synthetic-not-a-secret" },
  });
  const recorder = recordEvents(inst.adapter);
  cleanups.push(async () => { recorder.stop(); await inst.dispose(); await fake.close(); });
  const outcome = async (threadId: string, timeoutMs = 30_000) => {
    const done = await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId, timeoutMs);
    return { ok: (done as { ok: boolean }).ok };
  };
  const turn = (i: number) => ({ threadId: `thread-${i}`, botId: `bot-${i}`, text: `marker-${i}`, workload: { workloadClass: "interactive" as const, source: "person-turn" as const } });
  const counters = () => schedulerSnapshots().schedulers[0]?.counters;
  return { fake, inst, outcome, turn, counters };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const RAW_TAG = "qwen3.8:27b";
/** The unserved managed name must never reach an Ollama: it would load a second runner. */
const rawTagChats = (fake: Fake) => fake.chats.filter((chat) => chat.model === RAW_TAG).length;

/** Serve every held chat one at a time until `n` turns have ended, recording the peak concurrency at the provider. */
async function drain(s: Awaited<ReturnType<typeof setup>>, n: number) {
  for (let i = 0; i < n; i++) {
    await s.fake.waitForHeld(1, 25_000);
    s.fake.release();
    await pause(30);
  }
  for (let i = 0; i < n; i++) await s.outcome(`thread-${i}`);
}

describe("admission while the provider cannot be identified", () => {
  it("R1 provider unreachable at detection, reachable at dispatch: three resumed turns never exceed MAX_ACTIVE=1", async () => {
    const s = await setup("refuse");
    setTimeout(() => { s.fake.versionMode = "ok"; }, 300); // the sidecar comes up 300 ms later
    for (let i = 0; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i));
    await pause(1_500);
    const peekInFlight = s.fake.inFlight;
    await drain(s, 3);
    results.push({ test: "R1", maxInFlightAtProvider: s.fake.maxInFlight, inFlightAt1500ms: peekInFlight, schedulerReceived: s.counters()?.received ?? 0, providerChats: s.fake.chats.length, models: s.fake.chats.map((c) => c.model), versionProbes: s.fake.versionHits.length });
    expect(s.fake.maxInFlight).toBe(1);
    expect(s.counters()?.received ?? 0).toBe(s.fake.chats.length);
    expect(rawTagChats(s.fake)).toBe(0);
  }, 60_000);

  it("R1b slow /api/version (> 2 s detection timeout) at startup does not open a bypass", async () => {
    const s = await setup("slow");
    for (let i = 0; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i));
    await pause(3_500);
    await drain(s, 3);
    results.push({ test: "R1b", maxInFlightAtProvider: s.fake.maxInFlight, schedulerReceived: s.counters()?.received ?? 0, providerChats: s.fake.chats.length, versionProbes: s.fake.versionHits.length });
    expect(s.fake.maxInFlight).toBe(1);
  }, 60_000);

  it("R2 provider becomes available after startup: later requests are governed without waiting out a negative cache", async () => {
    const s = await setup("refuse");
    await s.inst.adapter.sendTurn(s.turn(0)); // first request meets the unreachable provider
    await pause(200);
    s.fake.versionMode = "ok";
    await pause(1_500);
    for (let i = 1; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i)); // 1 active + 2 waiting = the configured room
    await pause(1_500);
    await drain(s, 3);
    const firstGovernedAt = s.counters()?.received ?? 0;
    results.push({ test: "R2", maxInFlightAtProvider: s.fake.maxInFlight, schedulerReceived: firstGovernedAt, providerChats: s.fake.chats.length, versionProbes: s.fake.versionHits.length });
    expect(s.fake.maxInFlight).toBe(1);
    expect(s.counters()?.received ?? 0).toBe(s.fake.chats.length);
  }, 60_000);

  it("R3 temporary provider failure after a successful start keeps admission (no bypass)", async () => {
    const s = await setup("ok");
    await s.inst.adapter.sendTurn(s.turn(0));
    await drain(s, 1);
    s.fake.versionMode = "refuse";
    for (let i = 1; i < 4; i++) await s.inst.adapter.sendTurn(s.turn(i));
    await pause(1_000);
    const inFlightDuringOutage = s.fake.inFlight;
    for (let i = 1; i < 4; i++) { await s.fake.waitForHeld(1, 25_000); s.fake.release(); await pause(30); }
    for (let i = 1; i < 4; i++) await s.outcome(`thread-${i}`);
    results.push({ test: "R3", maxInFlightAtProvider: s.fake.maxInFlight, inFlightDuringOutage, schedulerReceived: s.counters()?.received ?? 0, providerChats: s.fake.chats.length });
    expect(s.fake.maxInFlight).toBe(1);
  }, 60_000);

  it("R4 a detection failure is not remembered as 'not Ollama' (negative cache)", async () => {
    const s = await setup("refuse");
    await Promise.all([0, 1, 2].map((i) => s.inst.adapter.sendTurn(s.turn(i))));
    await pause(150);
    const concurrentProbes = s.fake.versionHits.length;
    s.fake.versionMode = "ok";
    await pause(2_500);
    const governedSoonAfterRecovery = (s.counters()?.received ?? 0) > 0;
    await drain(s, 3);
    results.push({ test: "R4", concurrentProbesForThreeRequests: concurrentProbes, probesWithin2650ms: s.fake.versionHits.length, governedWithin2500msOfRecovery: governedSoonAfterRecovery, maxInFlightAtProvider: s.fake.maxInFlight });
    expect(concurrentProbes).toBeLessThanOrEqual(1);
    expect(governedSoonAfterRecovery).toBe(true);
  }, 60_000);

  it("R5 cancelling a turn while the provider is not yet identified never dispatches it and leaves no permit", async () => {
    const s = await setup("refuse");
    await s.inst.adapter.sendTurn(s.turn(0));
    await pause(300);
    await s.inst.adapter.interruptTurn("thread-0");
    await s.inst.adapter.interruptTurn("thread-0");
    const result = await s.outcome("thread-0");
    await pause(200);
    const active = schedulerSnapshots().schedulers[0]?.active ?? [];
    results.push({ test: "R5", ok: result.ok, providerChats: s.fake.chats.length, activePermits: active.length, counters: s.counters() ?? null });
    expect(result.ok).toBe(false);
    expect(s.fake.chats.length).toBe(0);
    expect(active).toEqual([]);
  }, 30_000);

  it("R6 a confirmed non-Ollama local server stays unscheduled and is not delayed", async () => {
    const s = await setup("not-ollama");
    const t0 = Date.now();
    await s.inst.adapter.sendTurn(s.turn(0));
    await s.inst.adapter.sendTurn(s.turn(1));
    // Not delayed by the scheduler: the first goes straight out; the second follows it through the driver's own
    // one-at-a-time queue for a local server (local-server-queue.ts), which applies with or without the scheduler.
    await s.fake.waitForHeld(1);
    const dispatchMs = Date.now() - t0;
    s.fake.release(); await s.outcome("thread-0");
    await s.fake.waitForHeld(1);
    s.fake.release(); await s.outcome("thread-1");
    results.push({ test: "R6", maxInFlightAtProvider: s.fake.maxInFlight, schedulers: schedulerSnapshots().schedulers.length, dispatchMs });
    expect(s.fake.maxInFlight).toBe(1);
    expect(schedulerSnapshots().schedulers.length).toBe(0);
    expect(dispatchMs).toBeLessThan(2_000);
  }, 30_000);

  it("R7 an instance explicitly configured as Ollama (catalog: \"ollama\") is always admitted, even before detection", async () => {
    const s = await setup("refuse", { catalog: "ollama" });
    setTimeout(() => { s.fake.versionMode = "ok"; }, 1_000);
    for (let i = 0; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i));
    await pause(500);
    const inFlight = s.fake.inFlight;
    await drain(s, 3);
    results.push({ test: "R7", maxInFlightAtProvider: s.fake.maxInFlight, inFlightAt500ms: inFlight, schedulerReceived: s.counters()?.received ?? 0, models: s.fake.chats.map((c) => c.model) });
    expect(s.fake.maxInFlight).toBe(1);
    expect(s.counters()?.received).toBe(3);
    expect(rawTagChats(s.fake)).toBe(0);
  }, 60_000);
});

describe("bounded readiness", () => {
  it("R8 waiting for the provider to answer never counts against the reply-wait (idle) timer", async () => {
    vi.stubEnv("OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS", "1000");
    const s = await setup("refuse");
    setTimeout(() => { s.fake.versionMode = "ok"; }, 1_600); // longer than the 1 s idle timeout
    await s.inst.adapter.sendTurn(s.turn(0));
    await s.fake.waitForHeld(1, 10_000);
    s.fake.release();
    const result = await s.outcome("thread-0");
    results.push({ test: "R8", ok: result.ok, schedulerReceived: s.counters()?.received ?? 0 });
    expect(result.ok).toBe(true);
    expect(s.counters()?.received).toBe(1);
  }, 30_000);

  it("R9 a provider still unidentified when the 15 s budget runs out is admitted, sends nothing under a raw tag, and leaks no permit", async () => {
    const s = await setup("refuse");
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i));
    const outcomes = await Promise.all([0, 1, 2].map((i) => s.outcome(`thread-${i}`, 40_000)));
    const endedMs = Date.now() - t0;
    await pause(200);
    const snap = schedulerSnapshots().schedulers[0];
    results.push({ test: "R9", endedMs, oks: outcomes.map((o) => o.ok), providerChats: s.fake.chats.length, models: s.fake.chats.map((c) => c.model), maxInFlightAtProvider: s.fake.maxInFlight, schedulerReceived: s.counters()?.received ?? 0, counters: s.counters() ?? null, activePermits: snap?.active.length ?? null, versionProbes: s.fake.versionHits.length });
    expect(s.counters()?.received).toBe(3); // admitted, never bypassed
    expect(s.fake.maxInFlight).toBeLessThanOrEqual(1);
    expect(rawTagChats(s.fake)).toBe(0); // no unintended model-tag substitution
    expect(snap?.active ?? []).toEqual([]); // no permit leak
    expect(endedMs).toBeGreaterThanOrEqual(14_000);
  }, 90_000);

  it("R10 a configured Ollama still unidentified after the readiness budget never gets the raw managed tag", async () => {
    const s = await setup("refuse", { catalog: "ollama" });
    for (let i = 0; i < 3; i++) await s.inst.adapter.sendTurn(s.turn(i));
    const outcomes = await Promise.all([0, 1, 2].map((i) => s.outcome(`thread-${i}`, 40_000).catch(() => ({ ok: null }))));
    while (s.fake.held() > 0) { s.fake.release(); await pause(20); }
    await pause(200);
    const snap = schedulerSnapshots().schedulers[0];
    results.push({ test: "R10", oks: outcomes.map((o) => o.ok), models: s.fake.chats.map((c) => c.model), maxInFlightAtProvider: s.fake.maxInFlight, activePermits: snap?.active.length ?? null, counters: s.counters() ?? null });
    expect(rawTagChats(s.fake)).toBe(0);
    expect(s.fake.maxInFlight).toBeLessThanOrEqual(1);
    expect(snap?.active ?? []).toEqual([]);
  }, 60_000);

  it("R12 provider recovers right after the readiness budget expires: the next turn is governed with the served tag", async () => {
    const s = await setup("refuse");
    await s.inst.adapter.sendTurn(s.turn(0));
    const first = await s.outcome("thread-0", 40_000);
    while (s.fake.held() > 0) { s.fake.release(); await pause(20); }
    s.fake.versionMode = "ok"; // recovery immediately after the 15 s budget
    await s.inst.adapter.sendTurn(s.turn(1));
    await s.fake.waitForHeld(1, 10_000);
    s.fake.release();
    const second = await s.outcome("thread-1");
    results.push({ test: "R12", firstOk: first.ok, secondOk: second.ok, models: s.fake.chats.map((c) => c.model), schedulerReceived: s.counters()?.received ?? 0 });
    expect(second.ok).toBe(true);
    expect(s.fake.chats.at(-1)?.model).toBe("qwen3.8:27b-omb-16k");
    expect(rawTagChats(s.fake)).toBe(0);
  }, 60_000);

  it("R13 cancelling a turn while it waits for the scheduler slot never dispatches it and frees nothing twice", async () => {
    const s = await setup("ok");
    await s.inst.adapter.sendTurn(s.turn(0));
    await s.fake.waitForHeld(1);
    await s.inst.adapter.sendTurn(s.turn(1));
    await pause(200);
    await s.inst.adapter.interruptTurn("thread-1");
    await s.inst.adapter.interruptTurn("thread-1");
    const cancelled = await s.outcome("thread-1");
    s.fake.release();
    const served = await s.outcome("thread-0");
    await pause(100);
    const snap = schedulerSnapshots().schedulers[0]!;
    results.push({ test: "R13", cancelledOk: cancelled.ok, servedOk: served.ok, providerChats: s.fake.chats.length, counters: snap.counters, active: snap.active.length });
    expect(cancelled.ok).toBe(false);
    expect(served.ok).toBe(true);
    expect(s.fake.chats.map((c) => c.marker)).toEqual(["marker-0"]);
    expect(snap.active).toEqual([]);
    expect(snap.counters).toMatchObject({ cancelledWaiting: 1, completed: 1 });
  }, 30_000);

  it("R14 the configured queue limits are unchanged by the fail-closed check", async () => {
    for (const [k, v] of Object.entries({ OPENMAUS_OLLAMA_MAX_ACTIVE_INFERENCE: "1", OPENMAUS_OLLAMA_MAX_INTERACTIVE_WAITING: "2", OPENMAUS_OLLAMA_MAX_WAITING_PER_BOT: "1", OPENMAUS_OLLAMA_INTERACTIVE_MAX_WAIT_MS: "180000", OPENMAUS_OLLAMA_BACKGROUND_WAITING_MAX: "8", OPENMAUS_OLLAMA_BACKGROUND_AGING_POLICY: "age:120" })) vi.stubEnv(k, v);
    const s = await setup("ok");
    await s.inst.adapter.sendTurn(s.turn(0));
    await drain(s, 1);
    const limits = schedulerSnapshots().schedulers[0]!.limits;
    results.push({ test: "R14", limits });
    expect(limits).toEqual({ maxActive: 1, maxInteractiveWaiting: 2, maxWaitingPerBot: 1, maxBackgroundWaiting: 8, interactiveMaxWaitMs: 180_000, backgroundAgingMs: 120_000 });
  }, 30_000);
});

describe("negative-cache duration (measurement)", () => {
  it("M1 measures how long a failed detection keeps a recovered Ollama ungoverned", async () => {
    const s = await setup("refuse");
    await s.inst.adapter.sendTurn(s.turn(0));
    await pause(200);
    s.fake.versionMode = "ok";
    const t0 = Date.now();
    let governedAfterMs: number | null = null;
    let i = 1;
    while (Date.now() - t0 < 75_000) {
      const before = s.counters()?.received ?? 0;
      await s.inst.adapter.sendTurn(s.turn(i));
      await pause(400);
      if ((s.counters()?.received ?? 0) > before) { governedAfterMs = Date.now() - t0; break; }
      while (s.fake.held() > 0) { s.fake.release(); await pause(20); }
      i += 1;
      await pause(4_600);
    }
    results.push({ test: "M1", governedAfterRecoveryMs: governedAfterMs, ungovernedRequestsSentMeanwhile: i - 1, versionProbes: s.fake.versionHits.map((t) => t - t0) });
    while (s.fake.held() > 0) { s.fake.release(); await pause(20); }
    expect(governedAfterMs).not.toBeNull();
  }, 120_000);
});
