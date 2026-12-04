/** What a bot is shown of a tab the companion extension drives: the accessibility tree of the frames in scope, and
 * their text. Security invariant: nothing from a frame whose origin the grant does not name is ever printed. */
import { isSensitiveInput } from "../../server/browser/cdp/sensitive.ts";
import { MASKED_VALUE, MAX_VISIBLE_TEXT_LENGTH } from "../browser-snapshot-limits.ts";
import { formatRef } from "./refs.ts";
import type { Scope } from "./scope.ts";

/** An accessibility node as Chrome's debugger reports it (Accessibility.getFullAXTree). */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export const MAX_SNAPSHOT_LINES = 5_000;
const NAME_CHARS = 200;
const VALUE_CHARS = 100;
const TEXT_CHARS = 300;
export const UNREADABLE_FRAME = "[not readable: other site]";

export type FrameInput = {
  frameId: string;
  loaderId: string;
  origin: string;
  title?: string;
  nodes: AXNode[] | "excluded";
  /** By backend node id: the type and naming attributes of each form field, which decide masking. A field with a value
   * and no entry is masked. */
  inputs?: Readonly<Record<number, { type: string; hints: ReadonlyArray<string | null> }>>;
  /** By the backend node id of an <iframe> element: the frame it holds. */
  childFrames?: Readonly<Record<number, string>>;
};

export type RefRecord = {
  ref: string;
  snapGen: number;
  navGen: number;
  frameId: string;
  loaderId: string;
  frameOrigin: string;
  backendNodeId: number;
  role: string;
  nameHash: string;
};

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem",
  "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
]);
const VALUED = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const FLATTENED = new Set(["generic", "none", "presentation", "GenericContainer", "Section", "LabelText", "Div"]);
const SKIPPED = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
const FRAME_ROLES = new Set(["Iframe", "IframePresentational"]);

const text = (value: { value?: unknown } | undefined) => (value?.value === undefined || value.value === null ? "" : String(value.value));
const clean = (value: string, max: number) => {
  const collapsed = value.replace(/\s+/gu, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
};

function outputRole(role: string): string {
  if (role === "StaticText") return "text";
  if (FRAME_ROLES.has(role)) return "iframe";
  return role.length > 1 && /^[A-Z][a-z]/u.test(role) ? role[0]!.toLowerCase() + role.slice(1) : role;
}

/** A short fingerprint of an element's accessible name, compared again before a ref is used. Not a secret. */
export function nameHash(name: string): string {
  let high = 0xdeadbeef, low = 0x41c6ce57;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36);
}

/** The role and name a ref is checked against, from a node as Chrome reports it. */
export function refIdentity(node: Pick<AXNode, "role" | "name">): { role: string; nameHash: string } {
  return { role: outputRole(text(node.role)), nameHash: nameHash(clean(text(node.name), NAME_CHARS)) };
}

type Frames = ReadonlyMap<string, FrameInput>;

function readable(frame: FrameInput | undefined, scope: Scope): frame is FrameInput & { nodes: AXNode[] } {
  return frame !== undefined && Array.isArray(frame.nodes) && scope.origins.includes(frame.origin);
}

function fieldValue(frame: FrameInput, node: AXNode): string {
  const value = text(node.value);
  if (value === "") return "";
  const input = node.backendDOMNodeId === undefined ? undefined : frame.inputs?.[node.backendDOMNodeId];
  // The name a field is announced by counts as a hint too: a field labelled "Password" by a <label> carries no attribute that says so.
  const masked = !input || isSensitiveInput(input.type, [...input.hints, String(node.name?.value ?? "")]) || /^[•●*]+$/u.test(value);
  return masked ? MASKED_VALUE : clean(value, VALUE_CHARS);
}

function states(node: AXNode): string {
  const properties = new Map((node.properties ?? []).map((property) => [property.name, property.value?.value]));
  const parts: string[] = [];
  const checked = properties.get("checked");
  if (checked === "true" || checked === true) parts.push("[checked]");
  else if (checked === "mixed") parts.push("[checked=mixed]");
  if (properties.get("disabled") === true) parts.push("[disabled]");
  if (properties.get("expanded") === true) parts.push("[expanded]");
  if (properties.get("selected") === true) parts.push("[selected]");
  return parts.join(" ");
}

type Walk = {
  frames: Frames;
  scope: Scope;
  budget: { nodes: number; chars: number };
  seen: Set<string>;
  line(depth: number, content: string): boolean;
  ref?(frame: FrameInput, node: AXNode, role: string, name: string): string | null;
};

function walkFrame(walk: Walk, frame: FrameInput & { nodes: AXNode[] }, depth: number): void {
  if (walk.seen.has(frame.frameId)) return;
  walk.seen.add(frame.frameId);
  const byId = new Map(frame.nodes.map((node) => [node.nodeId, node]));
  const visit = (node: AXNode | undefined, at: number): void => {
    if (!node || walk.budget.nodes <= 0) return;
    const role = text(node.role);
    if (SKIPPED.has(role)) return;
    const children = () => { for (const id of node.childIds ?? []) visit(byId.get(id), at + 1); };
    const flat = () => { for (const id of node.childIds ?? []) visit(byId.get(id), at); };
    if (node.ignored || role === "RootWebArea" || role === "WebArea") return flat();
    walk.budget.nodes--;
    const name = clean(text(node.name), NAME_CHARS);
    if (role === "StaticText") {
      const content = clean(text(node.name), TEXT_CHARS);
      if (content) walk.line(at, `- text: ${content}`);
      return;
    }
    const shown = outputRole(role);
    if (FRAME_ROLES.has(role)) {
      const child = node.backendDOMNodeId === undefined ? undefined : walk.frames.get(frame.childFrames?.[node.backendDOMNodeId] ?? "");
      if (!readable(child, walk.scope)) {
        walk.line(at, `- iframe ${UNREADABLE_FRAME}`);
        return;
      }
      if (walk.line(at, name ? `- iframe ${JSON.stringify(name)}:` : "- iframe:")) walkFrame(walk, child, at + 1);
      return;
    }
    const interactive = INTERACTIVE.has(shown);
    if (FLATTENED.has(role) && !name && !interactive) return flat();
    const parts = [`- ${shown}`];
    if (name) parts.push(JSON.stringify(name));
    const stateText = states(node);
    if (stateText) parts.push(stateText);
    const ref = interactive ? walk.ref?.(frame, node, shown, name) ?? null : null;
    if (ref) parts.push(`[ref=${ref}]`);
    if (VALUED.has(shown)) {
      const value = fieldValue(frame, node);
      if (value) parts.push(value === MASKED_VALUE ? `[value=${MASKED_VALUE}]` : `[value=${JSON.stringify(value)}]`);
      walk.line(at, parts.join(" "));
      return;
    }
    if (walk.line(at, parts.join(" "))) children();
  };
  visit(frame.nodes.find((node) => !node.parentId) ?? frame.nodes[0], depth);
}

function collect(frames: readonly FrameInput[], scope: Scope, ref?: Walk["ref"]): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  let truncated = false;
  const walk: Walk = {
    frames: new Map(frames.map((frame) => [frame.frameId, frame])),
    scope,
    budget: { nodes: MAX_SNAPSHOT_LINES * 2, chars: MAX_VISIBLE_TEXT_LENGTH },
    seen: new Set(),
    ...(ref ? { ref } : {}),
    line(depth, content) {
      const line = `${"  ".repeat(Math.min(depth, 40))}${content}`;
      if (lines.length >= MAX_SNAPSHOT_LINES || walk.budget.chars < line.length + 1) {
        truncated = true;
        walk.budget.nodes = 0;
        return false;
      }
      walk.budget.chars -= line.length + 1;
      lines.push(line);
      return true;
    },
  };
  const main = frames[0];
  if (readable(main, scope)) walkFrame(walk, main, 0);
  else lines.push(`- page ${UNREADABLE_FRAME}`);
  return { lines, truncated: truncated || walk.budget.nodes <= 0 };
}

/** The accessibility tree of the main frame and the frames in scope. `frames[0]` is the main frame. Each interactive
 * element gets a ref that names this snapshot and the document it was read from. */
export function formatSnapshot(frames: readonly FrameInput[], context: { snapGen: number; navGen: number; scope: Scope }): { text: string; refs: RefRecord[]; truncated: boolean } {
  const refs: RefRecord[] = [];
  const { lines, truncated } = collect(frames, context.scope, (frame, node, role, name) => {
    if (node.backendDOMNodeId === undefined) return null;
    const ref = formatRef(context.snapGen, refs.length + 1);
    refs.push({
      ref, snapGen: context.snapGen, navGen: context.navGen, frameId: frame.frameId, loaderId: frame.loaderId, frameOrigin: frame.origin,
      backendNodeId: node.backendDOMNodeId, role, nameHash: nameHash(name),
    });
    return ref;
  });
  if (truncated) lines.push("- … (the snapshot stops here: the page is larger than a snapshot shows)");
  return { text: lines.join("\n"), refs, truncated };
}

/** The same frames as plain text: what a person would read, with field values under the same masking and no refs. */
export function formatRead(frames: readonly FrameInput[], scope: Scope): { text: string; truncated: boolean } {
  const { lines, truncated } = collect(frames, scope);
  const plain = lines.map((line) => line.replace(/^\s*- (?:text: )?/u, ""));
  return { text: plain.join("\n"), truncated };
}
