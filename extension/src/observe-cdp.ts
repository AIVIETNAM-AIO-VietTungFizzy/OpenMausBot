// Reads a granted tab through the debugger: its frames, and for the frames the grant names their accessibility tree.
// Security invariant: no command is sent for a frame of another origin, so nothing of it is ever read.
import type { AXNode, FrameInput } from "../../shared/browser-device/observe.ts";
import type { Scope } from "../../shared/browser-device/scope.ts";

export interface TabCdp {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

type FrameTree = { frame: { id: string; loaderId: string; url: string; securityOrigin?: string; parentId?: string }; childFrames?: FrameTree[] };
type DescribedNode = { node: { frameId?: string; attributes?: string[] } };

const VALUED = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const FRAME_ROLES = new Set(["Iframe", "IframePresentational"]);
const MAX_DESCRIBED_PER_FRAME = 300;
const HINT_ATTRIBUTES = ["autocomplete", "name", "id", "placeholder", "aria-label"];

/** The origin Chrome holds the frame's document to. A document Chrome gives an origin of its own (a sandboxed frame,
 * a `data:` page) belongs to no site, whatever address it was loaded from. */
export function originOf(frame: { url: string; securityOrigin?: string }): string {
  if (frame.securityOrigin !== undefined && frame.securityOrigin !== "") return /^https?:\/\//u.test(frame.securityOrigin) ? frame.securityOrigin : "null";
  try { return new URL(frame.url).origin; } catch { return "null"; }
}

function flatten(tree: FrameTree, into: FrameTree["frame"][] = []): FrameTree["frame"][] {
  into.push(tree.frame);
  for (const child of tree.childFrames ?? []) flatten(child, into);
  return into;
}

/** Every frame of the tab as Chrome lists them now: the main frame first. */
export async function frameList(cdp: TabCdp): Promise<Array<{ frameId: string; loaderId: string; origin: string; url: string; main: boolean }>> {
  const { frameTree } = await cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree");
  return flatten(frameTree).map((frame, index) => ({ frameId: frame.id, loaderId: frame.loaderId, origin: originOf(frame), url: frame.url, main: index === 0 }));
}

function attribute(attributes: readonly string[] | undefined, name: string): string | null {
  if (!attributes) return null;
  for (let i = 0; i + 1 < attributes.length; i += 2) if (attributes[i] === name) return attributes[i + 1] ?? null;
  return null;
}

async function readFrame(cdp: TabCdp, frame: { frameId: string; loaderId: string; origin: string }): Promise<FrameInput> {
  let nodes: AXNode[];
  try {
    nodes = (await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId: frame.frameId })).nodes;
  } catch {
    return { ...frame, nodes: "excluded" };
  }
  const inputs: Record<number, { type: string; hints: Array<string | null> }> = {};
  const childFrames: Record<number, string> = {};
  let described = 0;
  for (const node of nodes) {
    const id = node.backendDOMNodeId;
    const role = String(node.role?.value ?? "");
    if (id === undefined || node.ignored || described >= MAX_DESCRIBED_PER_FRAME) continue;
    const valued = VALUED.has(role) && String(node.value?.value ?? "") !== "";
    if (!valued && !FRAME_ROLES.has(role)) continue;
    described += 1;
    try {
      const { node: element } = await cdp.send<DescribedNode>("DOM.describeNode", { backendNodeId: id });
      if (FRAME_ROLES.has(role)) { if (element.frameId) childFrames[id] = element.frameId; }
      else inputs[id] = { type: attribute(element.attributes, "type") ?? "text", hints: HINT_ATTRIBUTES.map((name) => attribute(element.attributes, name)) };
    } catch {
      // A node that went away mid-read keeps no entry: a field without one is masked, a frame without one is unreadable.
    }
  }
  return { ...frame, nodes, inputs, childFrames };
}

/** The tab's frames for the formatter: frames of an origin the grant does not name are never asked for their content. */
export async function collectFrames(cdp: TabCdp, scope: Scope): Promise<FrameInput[]> {
  const frames = await frameList(cdp);
  const read: FrameInput[] = [];
  for (const frame of frames) {
    const { frameId, loaderId, origin } = frame;
    read.push(scope.origins.includes(origin) ? await readFrame(cdp, { frameId, loaderId, origin }) : { frameId, loaderId, origin, nodes: "excluded" });
  }
  return read;
}
