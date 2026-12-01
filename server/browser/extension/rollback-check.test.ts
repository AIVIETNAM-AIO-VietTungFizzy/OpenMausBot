import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { rollbackBlockers, rollbackBlockersIn, rollbackCheckMain } from "./rollback-check.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function dataDir(config: unknown, bots: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-rollback-check-"));
  dirs.push(dir);
  if (config !== undefined) writeFileSync(join(dir, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
  if (bots !== undefined) writeFileSync(join(dir, "bots.json"), typeof bots === "string" ? bots : JSON.stringify(bots));
  return dir;
}

const extension = (value: Record<string, unknown>) => ({ browserProfiles: [{ id: "mine", name: "Mine", browser: "chrome" }], browserEngine: { extension: value } });

describe("whether an older release may start on this data", () => {
  it("blocks while the flag is on", () => {
    expect(rollbackBlockers(extension({ enabled: true }), [])).toEqual([{ kind: "flag-on" }]);
    expect(rollbackBlockers(extension({ enabled: "yes" }), [])).toEqual([{ kind: "flag-on" }]);
  });

  it("blocks while any profile is listed", () => {
    expect(rollbackBlockers(extension({ enabled: false, profiles: ["mine"] }), [])).toEqual([{ kind: "profiles-listed", id: "mine" }]);
  });

  it("names each bot still assigned to a listed profile", () => {
    const bots = [{ id: "bot-a", browserProfile: "mine" }, { id: "bot-b", browserProfile: "other" }, { id: "bot-c" }];
    expect(rollbackBlockers(extension({ profiles: ["mine"] }), bots)).toEqual([
      { kind: "profiles-listed", id: "mine" },
      { kind: "bot-assigned", id: "bot-a", profile: "mine" },
    ]);
  });

  it("passes once all three are cleared, and on data that never had the feature", () => {
    expect(rollbackBlockers(extension({ enabled: false, profiles: [] }), [{ id: "bot-a", browserProfile: "mine" }])).toEqual([]);
    expect(rollbackBlockers({ browserEngine: {} }, [{ id: "bot-a" }])).toEqual([]);
    expect(rollbackBlockers({}, [])).toEqual([]);
    expect(rollbackBlockersIn(dataDir(undefined, undefined))).toEqual([]);
  });

  it("treats anything it cannot read as a blocker", () => {
    expect(rollbackBlockers(null, [])).toEqual([{ kind: "unreadable", id: "config.json" }]);
    expect(rollbackBlockers(extension({ profiles: "mine" }), [])[0]).toMatchObject({ kind: "unreadable" });
    expect(rollbackBlockers({ browserEngine: { extension: "on" } }, [])[0]).toMatchObject({ kind: "unreadable" });
    expect(rollbackBlockers({}, { bots: [] })).toEqual([{ kind: "unreadable", id: "bots.json" }]);
    expect(rollbackBlockersIn(dataDir("{not json", []))).toEqual([{ kind: "unreadable", id: "config.json" }]);
    expect(rollbackBlockersIn(dataDir({}, "[oops"))).toEqual([{ kind: "unreadable", id: "bots.json" }]);
  });

  it("prints what to undo and returns 1, or returns 0", () => {
    const lines: string[] = [];
    const blocked = dataDir(extension({ enabled: true, profiles: ["mine"] }), [{ id: "bot-a", browserProfile: "mine" }]);
    expect(rollbackCheckMain([`--data=${blocked}`], {}, (line) => lines.push(line))).toBe(1);
    expect(lines.join("\n")).toContain("FAILED");
    expect(lines.join("\n")).toContain("bot bot-a is still assigned to extension profile mine");
    expect(lines).toHaveLength(4);
    const clear = dataDir(extension({ enabled: false, profiles: [] }), [{ id: "bot-a", browserProfile: "mine" }]);
    expect(rollbackCheckMain([], { OMB_DATA_DIR: clear }, () => {})).toBe(0);
    expect(rollbackCheckMain([], {}, () => {})).toBe(2);
    expect(rollbackCheckMain(["--force"], { OMB_DATA_DIR: clear }, () => {})).toBe(2);
  });

  it("runs as its own command against stored files, with no server", () => {
    const script = fileURLToPath(new URL("./rollback-check.ts", import.meta.url));
    const run = (dir: string) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, `--data=${dir}`], { encoding: "utf8" });
    const blocked = run(dataDir(extension({ enabled: true }), []));
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain("browserEngine.extension.enabled is on");
    const clear = dataDir({}, []);
    expect(run(clear).status).toBe(0);
    expect(execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, `--data=${clear}`], { encoding: "utf8" })).toContain("passed");
  });
});
