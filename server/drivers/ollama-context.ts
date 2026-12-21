// Ollama picks a context window from the machine's VRAM unless told otherwise: 4,096 tokens below 23 GB, which on a
// laptop is less than our system prompt and tool list, and it drops the excess without an error. The OpenAI and Anthropic
// routes every engine here speaks cannot set it (OpenAI's request has no such field), and /api/ps only knows a model once
// it runs. So a model gets a second name that carries the window: /api/create from the same weights copies nothing but a
// small manifest, and every engine can use that name as is.
import { totalmem } from "node:os";
import { JSON_BODY_LIMIT_BYTES, readBoundedJson } from "./openai-chat-fetch.ts";

const SUFFIX = /-omb-(\d+)k$/;
const MIN_WINDOW = 16_384;
const MAX_WINDOW = 65_536;
/** An estimate, generous on purpose: what a token of window costs in memory varies with the architecture. */
const WINDOW_BYTES_PER_TOKEN = 64 * 1024;
/** What macOS lets the GPU wire by default, and a fair share of a PC's memory. */
const MEMORY_SHARE = 0.75;

const nameFor = (model: string, window: number) => `${model.includes(":") ? model : `${model}:latest`}-omb-${window / 1024}k`;

export const isContextName = (model: string) => SUFFIX.test(model);

/** Ollama's own rule (internal/modelref, v0.40.16): a tag of `cloud`, or one ending in `-cloud`, runs on ollama.com, whose
 * /api/show answer carries no remote_host or remote_model. */
const CLOUD_TAG = /:(?:[^:/]*-)?cloud$/i;

/** The name a person picked, for one of ours coming back in a server's lists. */
export const pickedName = (model: string) => model.replace(SUFFIX, "");

/** An operator-set floor for served windows (e.g. OLLAMA_CONTEXT_LENGTH=32768 on a host that
 * serves a large model at a fixed window): the policy never serves below it. Unset or invalid
 * means no floor. The memory-share sizing above and the trained-architecture cap below still apply. */
const windowFloor = (): number | undefined => {
  const raw = process.env.OLLAMA_CONTEXT_LENGTH;
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= MIN_WINDOW ? Math.min(parsed, MAX_WINDOW) : undefined;
};

/** The largest power of two that leaves the weights room, between what an agent needs and what stays fast on a laptop. */
export function windowFor(modelBytes: number | undefined, trained: number | undefined, memoryBytes = totalmem()): number {
  const room = modelBytes === undefined ? 0 : memoryBytes * MEMORY_SHARE - modelBytes;
  let window = MIN_WINDOW;
  while (window < MAX_WINDOW && room / WINDOW_BYTES_PER_TOKEN >= window * 2) window *= 2;
  const floor = windowFloor();
  if (floor !== undefined) window = Math.max(window, floor);
  return trained && trained < window ? trained : window;
}

interface ShowFacts {
  /** A window the person set in a Modelfile. */
  pinned?: number;
  trained?: number;
  remote: boolean;
}

export function showFacts(show: unknown): ShowFacts {
  const row = (show && typeof show === "object" ? show : {}) as { parameters?: unknown; model_info?: unknown; remote_host?: unknown; remote_model?: unknown };
  const pinned = typeof row.parameters === "string" ? /^\s*num_ctx\s+(\d+)\s*$/m.exec(row.parameters)?.[1] : undefined;
  const info = row.model_info && typeof row.model_info === "object" ? Object.entries(row.model_info) : [];
  const trained = info.find(([key, value]) => key.endsWith(".context_length") && typeof value === "number" && value > 0)?.[1] as number | undefined;
  return { ...(pinned ? { pinned: Number(pinned) } : {}), ...(trained ? { trained } : {}), remote: Boolean(row.remote_host || row.remote_model) };
}

export interface ServedModel {
  model: string;
  /** Known only once decided; absent leaves the catalog's own figure. */
  window?: number;
}

const decided = new Map<string, ServedModel>();
const checkedAt = new Map<string, number>();
const deciding = new Map<string, Promise<ServedModel>>();
const cacheKey = (origin: string, model: string) => `${origin}\n${model}`;

/** What was decided for this model, without asking the server. */
export function servedModel(origin: string, model: string): ServedModel | undefined {
  return decided.get(cacheKey(origin, model));
}

async function json(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readBoundedJson(response, JSON_BODY_LIMIT_BYTES);
}

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function decide(origin: string, model: string, fetchImpl: typeof fetch, memoryBytes: number | undefined, known?: ServedModel): Promise<ServedModel> {
  const facts = showFacts(await json(fetchImpl, `${origin}/api/show`, post({ model }), 3_000));
  if (facts.remote || CLOUD_TAG.test(model)) return { model, ...(facts.trained ? { window: facts.trained } : {}) };
  if (facts.pinned) return { model, window: facts.pinned };
  const running = await json(fetchImpl, `${origin}/api/ps`, {}, 3_000).catch(() => null) as { models?: Array<{ name?: unknown; model?: unknown; context_length?: unknown }> } | null;
  const loaded = running?.models?.find((entry) => entry.name === model || entry.model === model || entry.name === `${model}:latest`)?.context_length;
  const tags = await json(fetchImpl, `${origin}/api/tags`, {}, 3_000).catch(() => null) as { models?: Array<{ name?: unknown; size?: unknown }> } | null;
  const row = tags?.models?.find((entry) => entry.name === model || entry.name === `${model}:latest`);
  const window = windowFor(typeof row?.size === "number" ? row.size : undefined, facts.trained, memoryBytes);
  // Already running with enough, from the person's OLLAMA_CONTEXT_LENGTH or a large machine's default: leave it so.
  if (typeof loaded === "number" && loaded >= window) return { model, window: loaded };
  if (loaded === undefined && known?.model === model && known.window !== undefined && known.window > window) return known;
  const name = nameFor(model, window);
  await json(fetchImpl, `${origin}/api/create`, post({ model: name, from: model, parameters: { num_ctx: window }, stream: false }), 15_000);
  return { model: name, window };
}

const RETRY_AFTER_MS = 60_000;
const RECHECK_AFTER_MS = 60_000;
const forgetLater = (forget: () => void) => { setTimeout(forget, RETRY_AFTER_MS).unref(); };

/** Never throws: anything that goes wrong (another server on this port, an older Ollama, a name it refuses) leaves the
 * model as it was for a minute, then tries again. */
export function serveWithWindow(origin: string, model: string, fetchImpl: typeof fetch = fetch, memoryBytes?: number): Promise<ServedModel> {
  if (isContextName(model)) return Promise.resolve({ model });
  const key = cacheKey(origin, model);
  const known = decided.get(key);
  if (known && Date.now() - (checkedAt.get(key) ?? 0) < RECHECK_AFTER_MS) return Promise.resolve(known);
  const running = deciding.get(key);
  if (running) return running;
  // Someone tidying `ollama list` may have removed our name. Only a clear "not found" counts: a busy server is still fine.
  // An original name may have been kept only because its running instance
  // had enough context. Reconsider that decision after it unloads or changes.
  const stillThere = known && known.model !== model
    ? fetchImpl(`${origin}/api/show`, { ...post({ model: known.model }), signal: AbortSignal.timeout(3_000) }).then((response) => response.status !== 404, () => true)
    : Promise.resolve(false);
  const attempt = stillThere
    .then((there) => there ? known! : decide(origin, model, fetchImpl, memoryBytes, known))
    .then((served) => { decided.set(key, served); checkedAt.set(key, Date.now()); return served; })
    .catch(() => {
      const unchanged = known?.model === model ? { ...known } : { model };
      decided.set(key, unchanged);
      checkedAt.set(key, Date.now());
      if (unchanged.window === undefined) forgetLater(() => {
        if (decided.get(key) !== unchanged) return;
        decided.delete(key);
        checkedAt.delete(key);
      });
      return unchanged;
    })
    .finally(() => { deciding.delete(key); });
  deciding.set(key, attempt);
  return attempt;
}

export type OllamaIdentity = "ollama" | "other" | "unknown";
const identities = new Map<string, Promise<OllamaIdentity>>();
const IDENTIFY_TIMEOUT_MS = 2_000;
export const IDENTIFY_WAIT_MS = 15_000;
const IDENTIFY_EVERY_MS = 1_000;

/** What `/api/version` says this server is. Only an answer counts (admission must fail closed): a connection that fails, times out or gets a
 * server error says nothing about what is listening, so "unknown" is never remembered and the next caller asks again.
 * "ollama" is kept for the process; "other" for a minute, as before. Callers that ask at the same time share one request. */
export function ollamaIdentity(origin: string, fetchImpl: typeof fetch = fetch): Promise<OllamaIdentity> {
  let answer = identities.get(origin);
  if (!answer) {
    answer = fetchImpl(`${origin}/api/version`, { signal: AbortSignal.timeout(IDENTIFY_TIMEOUT_MS) })
      .then(async (response): Promise<OllamaIdentity> => {
        if (response.status >= 500 || !response.ok) {
          void response.body?.cancel().catch(() => {});
          return response.status >= 500 ? "unknown" : "other";
        }
        const body = await response.json().catch(() => null) as { version?: unknown } | null;
        return typeof body?.version === "string" ? "ollama" : "other";
      }, (): OllamaIdentity => "unknown");
    identities.set(origin, answer);
    void answer.then((identity) => {
      if (identity === "unknown") identities.delete(origin);
      else if (identity === "other") forgetLater(() => identities.delete(origin));
    });
  }
  return answer;
}

/** The one thing only Ollama answers: `/api/version` with a version. False also while the server cannot be reached. */
export function isOllama(origin: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  return ollamaIdentity(origin, fetchImpl).then((identity) => identity === "ollama");
}

/** Asks again every second, for at most `waitMs`, while the server cannot be reached: a sidecar or Ollama that is still
 * starting gets a bounded moment to answer. Returns "unknown" when the time is up; rejects when `signal` aborts. */
export async function settledOllamaIdentity(origin: string, options: { signal?: AbortSignal; waitMs?: number; everyMs?: number; fetchImpl?: typeof fetch } = {}): Promise<OllamaIdentity> {
  const { signal, waitMs = IDENTIFY_WAIT_MS, everyMs = IDENTIFY_EVERY_MS, fetchImpl = fetch } = options;
  const deadline = Date.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    const identity = await ollamaIdentity(origin, fetchImpl);
    if (identity !== "unknown" || Date.now() + everyMs > deadline) return identity;
    await new Promise<void>((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(signal!.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, everyMs);
      signal?.addEventListener("abort", stop, { once: true });
    });
  }
}

export function forgetServedModels(): void {
  decided.clear();
  checkedAt.clear();
  deciding.clear();
  identities.clear();
}
