// Builds the unpacked extension into extension/dist (or extension/dist-test with --test).
// `--test` sets CCE_TEST, which adds the hooks the end-to-end tests drive. A build people install is made without it.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const test = process.argv.includes("--test");
const out = join(here, test ? "dist-test" : "dist");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["sw.ts", "popup.ts", "options.ts"].map((file) => join(here, "src", file)),
  outdir: out,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome125",
  define: { CCE_TEST: test ? "true" : "false" },
  // Dead branches behind CCE_TEST are dropped, so a build without --test carries none of the test hooks.
  minifySyntax: true,
  legalComments: "none",
  logLevel: "warning",
});
// A build people install must carry none of the hooks the end-to-end tests drive.
if (!test && readFileSync(join(out, "sw.js"), "utf8").includes("__cceTest")) {
  rmSync(out, { recursive: true, force: true });
  throw new Error("the test hooks are in a build made without --test");
}
for (const file of ["popup.html", "options.html"]) cpSync(join(here, "src", file), join(out, file));
cpSync(join(here, "manifest.json"), join(out, "manifest.json"));
console.log(`extension built: ${out}${test ? " (TEST BUILD: never install this one)" : ""}`);
