import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { containerExec } from "./container-computer.ts";
import { agentExec, agentLifecycle, agentPullFile, agentRuntimeStatus, agentVmReady } from "./vm-agent-client.ts";

const BOT_KEY = `bot:${"a".repeat(64)}`;
type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply>();
const calls: string[] = [];
let server: Server;
let url = "";
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "vm-agent-client-"));
  writeFileSync(join(dir, "token"), "test-token\n");
  server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    calls.push(`${req.method} ${path} ${req.headers.authorization ?? ""}`.trim());
    req.resume();
    req.on("end", () => {
      const reply = replies.get(path) ?? { status: 404, body: { error: "not found" } };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.OMB_VM_AGENT_URL;
  delete process.env.OMB_VM_AGENT_TOKEN_FILE;
  replies.clear();
  calls.length = 0;
});

function useAgent(at = url): void {
  process.env.OMB_VM_AGENT_URL = at;
  process.env.OMB_VM_AGENT_TOKEN_FILE = join(dir, "token");
}

describe("host VM agent helpers", () => {
  it("do nothing and leave the CLI path when no agent is configured", async () => {
    expect(await agentRuntimeStatus()).toBeNull();
    expect(await agentLifecycle(BOT_KEY, "start", true)).toBe(false);
    expect(await agentExec(BOT_KEY, "true", 5)).toBeNull();
    expect(await agentVmReady(BOT_KEY)).toBe(false);
    expect(await agentPullFile(BOT_KEY, "/home/cua/x.txt")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("refuse a half-configured agent instead of guessing", async () => {
    process.env.OMB_VM_AGENT_URL = url;
    await expect(agentVmReady(BOT_KEY)).rejects.toThrow(/must be set together/);
  });

  it("report the runtime only while the agent's health probe answers", async () => {
    useAgent();
    replies.set("/health", { status: 200, body: { ok: true, service: "vm-agent" } });
    expect(await agentRuntimeStatus()).toEqual({ runtime: "docker", available: ["docker"], daemonUp: true });
    replies.set("/health", { status: 503, body: {} });
    expect(await agentRuntimeStatus()).toBeNull();
  });

  it("send only start and stop to the agent, and surface what the agent refused", async () => {
    useAgent();
    replies.set("/lifecycle", { status: 200, body: {} });
    expect(await agentLifecycle(BOT_KEY, "remove", true)).toBe(false);
    expect(await agentLifecycle(BOT_KEY, "pull", true)).toBe(false);
    expect(calls).toEqual([]);
    expect(await agentLifecycle(BOT_KEY, "stop", true)).toBe(true);
    expect(calls).toEqual(["POST /lifecycle Bearer test-token"]);
    replies.set("/lifecycle", { status: 409, body: { error: "stop needs the active turn" } });
    await expect(agentLifecycle(BOT_KEY, "stop", false)).rejects.toMatchObject({ status: 409 });
  });

  it("fall back when the agent cannot be reached, but never for an answer", async () => {
    useAgent("http://127.0.0.1:9");
    expect(await agentLifecycle(BOT_KEY, "start", true)).toBe(false);
    expect(await agentExec(BOT_KEY, "true", 5)).toBeNull();
    useAgent();
    replies.set("/exec", { status: 403, body: { error: "forbidden" } });
    await expect(agentExec(BOT_KEY, "true", 5)).rejects.toMatchObject({ status: 403 });
  });

  it("treat only a running, healthy (or unchecked) VM as ready", async () => {
    useAgent();
    replies.set("/status", { status: 200, body: { container: "omb-vm", state: "running/healthy" } });
    expect(await agentVmReady(BOT_KEY)).toBe(true);
    replies.set("/status", { status: 200, body: { container: "omb-vm", state: "running/starting" } });
    expect(await agentVmReady(BOT_KEY)).toBe(false);
    replies.set("/status", { status: 200, body: { container: "omb-vm", state: "exited/none" } });
    expect(await agentVmReady(BOT_KEY)).toBe(false);
    replies.set("/status", { status: 401, body: {} });
    expect(await agentVmReady(BOT_KEY)).toBe(false);
    expect(await agentVmReady("../etc")).toBe(false);
  });

  it("let a missing file fall back to the local path and surface other pull errors", async () => {
    useAgent();
    replies.set("/attach-pull", { status: 404, body: { error: "no such file" } });
    expect(await agentPullFile(BOT_KEY, "/home/cua/missing.txt")).toBeNull();
    replies.set("/attach-pull", { status: 413, body: { error: "too big" } });
    await expect(agentPullFile(BOT_KEY, "/home/cua/big.bin")).rejects.toMatchObject({ status: 413 });
  });
});

describe("containerExec with the host VM agent", () => {
  const cli = { runtime: "docker" as const, exec: async () => ({ stdout: "cli", stderr: "", code: 0 }) };

  it("runs a Local VM's command through the agent", async () => {
    useAgent();
    replies.set("/exec", { status: 200, body: { exitCode: 0, stdout: "agent", stderr: "", timedOut: false } });
    const result = await containerExec({ containerName: "omb-vm", key: BOT_KEY }, "echo hi", cli);
    expect(result.stdout).toBe("agent");
  });

  it("keeps the CLI for a container without a Local VM key, and when the agent is unreachable", async () => {
    useAgent();
    replies.set("/exec", { status: 200, body: { exitCode: 0, stdout: "agent", stderr: "", timedOut: false } });
    expect((await containerExec({ containerName: "vps-box" }, "echo hi", cli)).stdout).toBe("cli");
    expect(calls).toEqual([]);
    useAgent("http://127.0.0.1:9");
    expect((await containerExec({ containerName: "omb-vm", key: BOT_KEY }, "echo hi", cli)).stdout).toBe("cli");
  });
});
