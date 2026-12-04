// The extension acts in a visible tab without its window's keyboard focus, and must never take that focus or pretend a
// page has it: no focus emulation, no selecting a tab, no raising or focusing a window, no bringing a page to front.
// Nor may it send anything that gives the page user activation, which a page can spend on a window that takes the focus:
// no mouse press, key or text insertion from the debugger, and no script run with a user gesture (Chrome 158).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const FORBIDDEN = [
  /Emulation\.setFocusEmulationEnabled/u, /["'`]Emulation\./u, /Page\.bringToFront/u, /Target\.activateTarget/u,
  /chrome\.windows\.update\s*\(/u, /chrome\.tabs\.update\s*\(/u, /chrome\.tabs\.highlight\s*\(/u, /\bfocused\s*:\s*true\b/u, /\bactive\s*:\s*true\b(?![^)]*lastFocusedWindow)/u,
  /chrome\.tabs\.create\s*\(/u, /chrome\.windows\.create\s*\(/u, /Target\.createTarget/u, /\bbringToFront\b/u, /\bsetFocusEmulationEnabled\b/u,
  /Input\.insertText/u, /Input\.dispatchKeyEvent/u, /Input\.dispatchTouchEvent/u, /Input\.imeSetComposition/u, /mousePressed/u, /mouseReleased/u, /Input\.emulateTouch/u,
  /userGesture\s*:\s*true/u, /Input\.dispatchDragEvent/u,
];
// The built worker too, where shared code is bundled in: method names written another way still leave these strings.
const BUILT = ["bringToFront", "setFocusEmulationEnabled", "activateTarget", "Target.createTarget", "Input.insertText", "Input.dispatchKeyEvent", "mousePressed", "Input.dispatchTouchEvent"];

describe("the extension never takes the person's focus", () => {
  it("has no code that emulates focus, selects a tab, or raises or focuses a window", () => {
    const files = readdirSync(SRC).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(3);
    const hits = files.flatMap((name) => {
      const text = readFileSync(join(SRC, name), "utf8");
      return FORBIDDEN.filter((pattern) => pattern.test(text)).map((pattern) => `${name}: ${pattern.source}`);
    });
    expect(hits).toEqual([]);
  });

  it("has none of those commands in the built extension either", async () => {
    const { build } = await import("esbuild");
    const out = await build({ entryPoints: [join(SRC, "sw.ts"), join(SRC, "popup.ts")], bundle: true, write: false, format: "esm", platform: "browser", outdir: "/tmp/focus-guard" });
    const code = out.outputFiles.map((file) => file.text).join("\n");
    expect(code.length).toBeGreaterThan(1000);
    expect(BUILT.filter((name) => code.includes(name))).toEqual([]);
  });

  it("sends the debugger no input but the wheel", () => {
    const text = readFileSync(join(SRC, "actions.ts"), "utf8");
    expect([...text.matchAll(/"Input\.(\w+)"/gu)].map((match) => match[1])).toEqual(["dispatchMouseEvent"]);
    expect(text).toMatch(/"Input\.dispatchMouseEvent", \{ type: "mouseWheel"/u);
  });
});

describe("the scripts the extension runs in a page", () => {
  it("are each one valid function", async () => {
    const { SCRIPTS } = await import("../src/actions.ts");
    for (const [name, text] of Object.entries(SCRIPTS)) {
      expect(() => new Function(`return (${text});`)(), name).not.toThrow();
      expect(typeof new Function(`return (${text});`)(), name).toBe("function");
    }
    // Each script that acts first looks, in its own frame, for the person's activation, before anything else.
    for (const name of ["click", "fill", "insert", "press"] as const) {
      expect(SCRIPTS[name], name).toMatch(/^function \([\w, ]*\) \{ if \(navigator\.userActivation\.isActive\) return "user_active";/u);
    }
  });
});
