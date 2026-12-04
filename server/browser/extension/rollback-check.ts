// `node dist-server/browser/extension/rollback-check.js [--data=DIR]`
// Says whether this data directory may be started by a release that does not know `browserEngine.extension`. Such a
// release drops the key and treats the listed profiles as ordinary built-in browser profiles, so a bot still assigned to
// one would work in the server's own browser. Exit 0: safe. Exit 1: what must be undone first, one line each.
// Reads the stored files only, so it also runs with the server stopped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type RollbackBlocker =
  | { kind: "unreadable"; id: string }
  | { kind: "flag-on" }
  | { kind: "profiles-listed"; id: string }
  | { kind: "bot-assigned"; id: string; profile: string };

type StoredConfig = { browserEngine?: { extension?: { enabled?: unknown; profiles?: unknown } } };
type StoredBot = { id?: unknown; browserProfile?: unknown };

/** Security invariant: anything unexpected in the stored shape counts as a blocker, never as "nothing to undo". */
export function rollbackBlockers(config: unknown, bots: unknown): RollbackBlocker[] {
  const blockers: RollbackBlocker[] = [];
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(config)) return [{ kind: "unreadable", id: "config.json" }];
  const engine = (config as StoredConfig).browserEngine;
  const extension = isRecord(engine) ? engine.extension : undefined;
  const listed = new Set<string>();
  if (extension !== undefined) {
    if (!isRecord(extension)) return [{ kind: "unreadable", id: "config.json browserEngine.extension" }];
    if (extension.enabled !== undefined && extension.enabled !== false) blockers.push({ kind: "flag-on" });
    if (extension.profiles !== undefined) {
      if (!Array.isArray(extension.profiles)) return [{ kind: "unreadable", id: "config.json browserEngine.extension.profiles" }];
      for (const profile of extension.profiles) {
        listed.add(String(profile));
        blockers.push({ kind: "profiles-listed", id: String(profile) });
      }
    }
  }
  if (!Array.isArray(bots)) return [...blockers, { kind: "unreadable", id: "bots.json" }];
  for (const bot of bots as StoredBot[]) {
    if (!isRecord(bot)) { blockers.push({ kind: "unreadable", id: "bots.json" }); continue; }
    if (typeof bot.browserProfile === "string" && listed.has(bot.browserProfile)) {
      blockers.push({ kind: "bot-assigned", id: String(bot.id), profile: bot.browserProfile });
    }
  }
  return blockers;
}

function stored(file: string, absent: unknown): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return absent;
    return undefined;
  }
  try { return JSON.parse(text); } catch { return undefined; }
}

/** A data directory with no config and no bots has nothing to undo. */
export function rollbackBlockersIn(dataDir: string): RollbackBlocker[] {
  return rollbackBlockers(stored(join(dataDir, "config.json"), {}), stored(join(dataDir, "bots.json"), []));
}

const DESCRIBED: { [K in RollbackBlocker["kind"]]: (blocker: Extract<RollbackBlocker, { kind: K }>) => string } = {
  unreadable: (blocker) => `cannot read ${blocker.id}: fix it or restore it before rolling back`,
  "flag-on": () => "browserEngine.extension.enabled is on: turn it off",
  "profiles-listed": (blocker) => `browser profile ${blocker.id} is still listed in browserEngine.extension.profiles: remove it`,
  "bot-assigned": (blocker) => `bot ${blocker.id} is still assigned to extension profile ${blocker.profile}: give it another browser profile`,
};

export function rollbackCheckMain(argv: readonly string[], env: Record<string, string | undefined> = process.env, out: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): number {
  let dataDir = env.OMB_DATA_DIR;
  for (const arg of argv) {
    if (!arg.startsWith("--data=")) { out(`unknown argument ${arg}; usage: rollback-check [--data=DIR]`); return 2; }
    dataDir = arg.slice("--data=".length);
  }
  if (!dataDir) { out("no data directory: pass --data=DIR or set OMB_DATA_DIR"); return 2; }
  const blockers = rollbackBlockersIn(dataDir);
  if (!blockers.length) { out(`rollback check passed for ${dataDir}: no extension profile is in use`); return 0; }
  out(`rollback check FAILED for ${dataDir}: do not start an older release on this data yet`);
  for (const blocker of blockers) out(`- ${(DESCRIBED[blocker.kind] as (blocker: RollbackBlocker) => string)(blocker)}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = rollbackCheckMain(process.argv.slice(2));
}
