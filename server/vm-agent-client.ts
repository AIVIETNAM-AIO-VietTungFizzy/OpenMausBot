// Client for the restricted host VM agent.
//
// Target-aware client for the host-side Local VM agent. Used by
// container-computer.ts (status/exec/lifecycle) and the internal attach-file
// and vm-inbox routes (pull/push) when OMB_VM_AGENT_URL +
// OMB_VM_AGENT_TOKEN_FILE are set. Otherwise the existing CLI path is used
// untouched (vmAgentConfigFromEnv() returns null).
//
// Targets reuse LocalVmTarget.key: "shared" | "bot:<64hex>" | "pool:<seat>".
// Keys are server-derived (never caller-controlled); anything else is refused
// fail-closed before any network call.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  extensionForFileMime,
  extensionForMime,
  FILE_MAX_BYTES,
  IMAGE_MAX_BYTES,
  saveFile,
  saveImage,
} from "./attachments.ts";
import { ATTACH_SUPPORTED_TYPES, type SavedBotAttachment } from "./bot-attachment.ts";
import { mimeFor } from "./message-file.ts";
import { resolveVmReadiness } from "./chat-vm-readiness.ts";

export interface VmAgentConfig {
  url: string; // the host VM agent's private http URL
  tokenFile: string; // mounted read-only, e.g. /run/secrets/vm-agent-token
}

export interface VmExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const URL_RE = /^http:\/\/(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)(:\d+)?$/;
const TARGET_RE = /^(shared|bot:[0-9a-f]{64}|pool:\d+)$/;

export function vmAgentConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VmAgentConfig | null {
  const url = env.OMB_VM_AGENT_URL?.trim();
  const tokenFile = env.OMB_VM_AGENT_TOKEN_FILE?.trim();
  if (!url && !tokenFile) return null; // not configured: CLI path
  if (!url || !tokenFile) throw new Error("OMB_VM_AGENT_URL and OMB_VM_AGENT_TOKEN_FILE must be set together");
  if (!URL_RE.test(url)) throw new Error("OMB_VM_AGENT_URL must be a private http URL (never 0.0.0.0 or public)");
  return { url, tokenFile };
}

/** Null when the agent is not configured (harness keeps its CLI path). */
export function vmAgentClient(env: NodeJS.ProcessEnv = process.env): VmAgentClient | null {
  const cfg = vmAgentConfigFromEnv(env);
  return cfg ? new VmAgentClient(cfg) : null;
}

export class VmAgentClient {
  private cfg: VmAgentConfig;
  constructor(cfg: VmAgentConfig) {
    this.cfg = cfg;
  }

  private async call(path: string, body: unknown, timeoutMs: number): Promise<Response> {
    const token = (await readFile(this.cfg.tokenFile, "utf8")).trim(); // per-call: rotation-friendly
    if (!token) throw new Error("vm-agent token is empty");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(new URL(path, this.cfg.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        // Preserve the upstream status: the harness maps these to actionable
        // errors (bad token/URL, loopback violation, lockout) instead of a
        // generic 500 that hides misconfiguration.
        const err = await res.json().catch(() => ({}));
        throw Object.assign(
          new Error((err as { error?: string }).error ?? `vm-agent auth failed (${res.status}): check token/URL`),
          { status: res.status },
        );
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  private target(key: string): string {
    if (!TARGET_RE.test(key)) throw new Error(`vm-agent: refusing unknown target (fail-closed)`);
    return key;
  }

  /** No-auth liveness probe (the agent's /health is intentionally public). */
  async health(timeoutMs = 3000): Promise<{ ok: boolean; service: string }> {
    const res = await fetch(new URL("/health", this.cfg.url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw Object.assign(new Error(`vm-agent health failed: ${res.status}`), { status: res.status });
    return (await res.json()) as { ok: boolean; service: string };
  }

  async status(key: string): Promise<{ container: string; state: string }> {
    const token = (await readFile(this.cfg.tokenFile, "utf8")).trim();
    const res = await fetch(new URL(`/status?target=${encodeURIComponent(this.target(key))}`, this.cfg.url), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw Object.assign(new Error(`vm-agent status failed: ${res.status}`), { status: res.status >= 500 ? 502 : res.status });
    return (await res.json()) as { container: string; state: string };
  }

  async exec(key: string, command: string, seconds: number): Promise<VmExecResult> {
    if (!command.trim()) throw Object.assign(new Error("command is required"), { status: 400 });
    if (command.length > 20_000) throw Object.assign(new Error("command is too long"), { status: 400 });
    const secs = Math.min(Math.max(Math.floor(seconds), 1), 300);
    const res = await this.call("/exec", { target: this.target(key), command, timeout_seconds: secs }, (secs + 20) * 1000);
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw Object.assign(new Error(err.error ?? `vm-agent exec failed: ${res.status}`), { status: res.status });
    }
    return (await res.json()) as VmExecResult;
  }

  async lifecycle(key: string, action: "start" | "stop", activeTurn: boolean): Promise<void> {
    const res = await this.call("/lifecycle", { target: this.target(key), action, activeTurn }, 120_000);
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw Object.assign(new Error(err.error ?? `vm-agent ${action} failed: ${res.status}`), { status: res.status });
    }
  }

  async pull(key: string, guestPath: string): Promise<{ name: string; bytes: number; data: Buffer }> {
    const res = await this.call("/attach-pull", { target: this.target(key), path: guestPath }, 90_000);
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw Object.assign(new Error(err.error ?? `vm-agent pull failed: ${res.status}`), { status: res.status });
    }
    const body = (await res.json()) as { name: string; bytes: number; dataBase64: string };
    return { name: body.name, bytes: body.bytes, data: Buffer.from(body.dataBase64, "base64") };
  }

  async push(key: string, name: string, data: Buffer): Promise<{ guestPath: string; bytes: number }> {
    if (!data.length || data.length > 25 * 1024 * 1024) {
      throw Object.assign(new Error("file empty or exceeds attachment size limit"), { status: 413 });
    }
    const res = await this.call(
      "/attach-push",
      { target: this.target(key), name, dataBase64: data.toString("base64") },
      120_000,
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw Object.assign(new Error(err.error ?? `vm-agent push failed: ${res.status}`), { status: res.status });
    }
    return (await res.json()) as { guestPath: string; bytes: number };
  }
}

/** An error the agent answered with (it carries an HTTP status), as opposed to an agent that could not be reached. */
function agentAnswered(error: unknown): boolean {
  return typeof (error as { status?: unknown } | null)?.status === "number";
}

/** The harness image ships no container CLI, so its probes fail there. When the agent is configured and its health probe
 * answers, the control plane counts as available; every real operation still goes through the agent's allow-lists.
 * Null when no agent is configured or it does not answer (the CLI result stands). */
export async function agentRuntimeStatus(): Promise<{ runtime: "docker"; available: ["docker"]; daemonUp: true } | null> {
  const agent = vmAgentClient();
  if (!agent) return null;
  try {
    await agent.health();
    return { runtime: "docker", available: ["docker"], daemonUp: true };
  } catch {
    return null;
  }
}

/** Start or stop through the agent. False when the action is not one the agent runs (pull, run and remove keep the CLI
 * path), no agent is configured or it cannot be reached; an error the agent answered is rethrown. The agent refuses a
 * stop unless activeTurn is true, which callers pass only once no conflicting turn holds the target. */
export async function agentLifecycle(key: string, action: string, activeTurn: boolean): Promise<boolean> {
  if (action !== "start" && action !== "stop") return false;
  const agent = vmAgentClient();
  if (!agent) return false;
  try {
    await agent.lifecycle(key, action, activeTurn);
    return true;
  } catch (error) {
    if (agentAnswered(error)) throw error;
    return false;
  }
}

/** Run a command through the agent; its answer is authoritative (it checks the target's labels itself). Null when the
 * target has no key (a VPS container, not a Local VM the agent manages), no agent is configured or it cannot be reached. */
export async function agentExec(key: string | undefined, command: string, seconds: number): Promise<VmExecResult | null> {
  const agent = key === undefined ? null : vmAgentClient();
  if (!agent || key === undefined) return null;
  try {
    return await agent.exec(key, command, seconds);
  } catch (error) {
    if (agentAnswered(error)) throw error;
    return null;
  }
}

/** Whether the agent reports this exact server-derived target managed, running and healthy, so it may be leased and
 * assigned (the harness's CLI status can never see an agent-run VM). Any agent error, or no agent, is false; a
 * misconfigured agent (only one of its two settings) throws. Shell assignment never waits on desktop health. */
export async function agentVmReady(key: string): Promise<boolean> {
  const agent = vmAgentClient();
  if (!agent) return false;
  try {
    return (await resolveVmReadiness(agent, key)).ready;
  } catch {
    return false;
  }
}

/** Pull a file from the turn's VM through the agent into the attachment store (the server has no bind of the VM's
 * workspace). Null when no agent is configured or the file is not there (404), so the caller keeps its local path and
 * its "no such file" answer; any other agent error surfaces. */
export async function agentPullFile(key: string, guestPath: string, requestedName?: string): Promise<SavedBotAttachment | null> {
  const agent = vmAgentClient();
  if (!agent) return null;
  try {
    const pulled = await agent.pull(key, guestPath);
    return saveAgentPull(pulled.name, pulled.data, requestedName);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status !== 404) throw error;
    return null;
  }
}

function agentStatusError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

/** Persist bytes pulled from the VM through the same attachment store and
 * limits as chat uploads. The VM filename is never trusted as a host path:
 * saveFile/saveImage assign the stored name. */
export async function saveAgentPull(
  name: string,
  data: Buffer,
  requestedName?: string,
): Promise<SavedBotAttachment> {
  const mime = mimeFor(name);
  const label = requestedName?.trim() || basename(name);
  if (extensionForMime(mime)) {
    if (data.byteLength > IMAGE_MAX_BYTES) throw agentStatusError(413, `image exceeds ${IMAGE_MAX_BYTES} bytes`);
    const saved = saveImage(data, mime);
    return { attachment: { kind: "image", path: saved.path, mime: saved.mime, name: label, source: `vm:${name}` }, bytes: saved.bytes };
  }
  if (!extensionForFileMime(mime)) {
    throw agentStatusError(415, `${name} is not a supported attachment type. Supported: ${ATTACH_SUPPORTED_TYPES}.`);
  }
  if (data.byteLength > FILE_MAX_BYTES) throw agentStatusError(413, `file exceeds ${FILE_MAX_BYTES} bytes`);
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    yield data;
  })();
  const saved = await saveFile(chunks, label || basename(name), mime, { expectedBytes: data.byteLength });
  return { attachment: { kind: "file", path: saved.path, mime: saved.mime, name: saved.name, source: `vm:${name}` }, bytes: saved.bytes };
}
