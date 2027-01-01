import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGraphQuery,
  graphEdgeClass,
  graphEdgeCoordinates,
  graphFilterSummary,
  graphFocusWrapTarget,
  graphKnowledgeOverview,
  graphNeighborLabel,
  graphPanDelta,
  graphRendererFallback,
  graphRelationshipDescription,
  graphRendererVisibility,
  graphRefKey,
  graphStateAfterRendererSwitch,
  graphStatus,
  graphZoomTarget,
  renderRelationshipEditor,
  layoutGraphNodes,
  updateGraphListSelection,
  visibleGraphState,
} from "../../../apps/review-ui/public/graph.js";
import { graph3dEdgeStyle, graph3dMotionSettings, graphDataUnchanged, layoutGraphNodes3D } from "../../../apps/review-ui/public/graph3d-layout.js";
import {
  clearGraphTooltip,
  clearGraphObjects,
  createGraphPointerSelectionGuard,
  disposeGraphRenderer,
  graph3dNavigationIndex,
  initializeGraphRenderer,
} from "../../../apps/review-ui/public/graph3d-lifecycle.js";
import { createGraphTransition, graph2DFrame } from "../../../apps/review-ui/public/graph-navigation.js";

class EditorElement {
  children: EditorElement[] = [];
  value = "";
  textContent = "";
  disabled = false;
  required = false;
  focus = vi.fn();
  listeners = new Map<string, (event: { preventDefault: () => void }) => Promise<void> | void>();
  constructor(readonly tag: string) {}
  append(...children: EditorElement[]) { this.children.push(...children); }
  replaceChildren(...children: EditorElement[]) { this.children = children; }
  setAttribute() {}
  addEventListener(name: string, handler: (event: { preventDefault: () => void }) => Promise<void> | void) { this.listeners.set(name, handler); }
  async fire(name: string) { await this.listeners.get(name)?.({ preventDefault: () => {} }); }
  descendants(tag: string): EditorElement[] {
    return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.descendants(tag)]);
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("knowledge graph explorer helpers", () => {
  it("grounds the overview in loaded memory types, distinct proposals, and supporting evidence", () => {
    const nodes = [
      { kind: "memory", id: "m1", type: "coding_rule" },
      { kind: "memory", id: "m2", type: "coding_rule" },
      { kind: "memory", id: "m3" },
      { kind: "candidate", id: "c1", type: "project_fact" },
      { kind: "session", id: "s1" }, { kind: "tag", id: "t1" },
    ];
    const overview = graphKnowledgeOverview(nodes);
    expect(overview.saved.map(node => node.id)).toEqual(["m1", "m2", "m3"]);
    expect(overview.proposals.map(node => node.id)).toEqual(["c1"]);
    expect(overview.evidenceCount).toBe(2);
    expect(overview.memoryTypes).toEqual([{ type: "coding_rule", count: 2 }, { type: "", count: 1 }]);
  });

  it("progressively explores a category without inventing edges or excluding a focused neighbor", () => {
    const memory = { kind: "memory", id: "m", type: "coding_rule" };
    const proposal = { kind: "candidate", id: "c" };
    const tag = { kind: "tag", id: "t" };
    const edge = { source: memory, target: proposal, type: "supports", origin: "manual" as const, confidence: 1, rationale: "Confirmed." };
    const graph = { nodes: [memory, proposal, tag], edges: [edge], focused: false, exploration: "memory", memoryType: "coding_rule" };
    expect(visibleGraphState(graph)).toEqual({ nodes: [memory], edges: [] });
    const { memoryType: _memoryType, ...allTypes } = graph;
    expect(visibleGraphState({ ...allTypes, exploration: "evidence" })).toEqual({ nodes: [tag], edges: [] });
    expect(visibleGraphState({ ...graph, focused: true, entityDetails: { entity: memory, neighbors: [proposal], edges: [edge] } }))
      .toEqual({ nodes: [memory, proposal], edges: [edge] });
  });

  it("summarizes submitted filters in user-facing language without exposing enum names", () => {
    expect(graphFilterSummary({ search: "", kinds: [], relationshipTypes: [] })).toBe("No filters applied.");
    expect(graphFilterSummary({
      search: "  cache & token  ", kinds: ["candidate", "audit_event"], relationshipTypes: ["supersedes", "derived_from"],
    })).toBe('Search: "cache & token" · Showing: Memory proposals, Activity events · Connections: Supersedes (replaces), Derived from');
  });

  it("expands in-app with inert background, Escape restore, and focus returned without browser fullscreen", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    class WorkspaceElement {
      inert = false;
      textContent = "";
      tabIndex = -1;
      attributes = new Map<string, string>();
      children: WorkspaceElement[] = [];
      parentElement: WorkspaceElement | null = null;
      listeners = new Map<string, (event: { key: string; defaultPrevented: boolean; preventDefault(): void }) => void>();
      classList = { toggle: vi.fn() };
      focus = vi.fn();
      setAttribute(name: string, value: string) { this.attributes.set(name, value); }
      removeAttribute(name: string) { this.attributes.delete(name); }
      addEventListener(name: string, handler: (event: { key: string; defaultPrevented: boolean; preventDefault(): void }) => void) { this.listeners.set(name, handler); }
      getBoundingClientRect() { return { left: 0, top: 0, width: 1200, height: 800 }; }
    }
    const elements = new Map<string, WorkspaceElement>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, new WorkspaceElement());
      return elements.get(id)!;
    };
    const workspace = element("graph-workspace");
    const background = new WorkspaceElement();
    const alreadyInert = new WorkspaceElement();
    alreadyInert.inert = true;
    const body = new WorkspaceElement();
    workspace.parentElement = body;
    body.children = [workspace, background, alreadyInert];
    const priorFocus = { focus: vi.fn() };
    const documentListeners = new Map<string, (event: { key: string; defaultPrevented: boolean; preventDefault(): void }) => void>();
    context.document = {
      getElementById: element, body, activeElement: priorFocus,
      addEventListener: (name: string, handler: (event: { key: string; defaultPrevented: boolean; preventDefault(): void }) => void) => documentListeners.set(name, handler),
    };
    context.window = { matchMedia: () => ({ matches: true }) };
    runInContext("setupGraphWorkspace(); setWorkspaceExpanded(true)", context);
    expect(workspace.attributes.get("role")).toBe("dialog");
    expect(workspace.attributes.get("aria-modal")).toBe("true");
    expect(element("graph-expand").focus).toHaveBeenCalledOnce();
    expect(background.inert).toBe(true);
    // Dispatched on the document: focus may have fallen back to the body after a re-render.
    documentListeners.get("keydown")!({ key: "Escape", defaultPrevented: false, preventDefault: vi.fn() });
    expect(workspace.attributes.has("aria-modal")).toBe(false);
    expect(element("graph-expand").attributes.get("aria-pressed")).toBe("false");
    expect(background.inert).toBe(false);
    expect(alreadyInert.inert).toBe(true);
    expect(priorFocus.focus).toHaveBeenCalledOnce();
  });

  it("wraps reverse and forward Tab from programmatically focused elements outside the tab order", () => {
    const order: object[] = [];
    const element = () => {
      const item = {
        compareDocumentPosition(other: object) {
          return order.indexOf(other) > order.indexOf(item) ? 4 : 2;
        },
      };
      order.push(item);
      return item;
    };
    const heading = element();
    const first = element();
    const middle = element();
    const last = element();
    const trailing = element();
    const focusable = [first, middle, last];
    expect(graphFocusWrapTarget(focusable, heading, true)).toBe(last);
    expect(graphFocusWrapTarget(focusable, first, true)).toBe(last);
    expect(graphFocusWrapTarget(focusable, middle, true)).toBeUndefined();
    expect(graphFocusWrapTarget(focusable, heading, false)).toBeUndefined();
    expect(graphFocusWrapTarget(focusable, last, false)).toBe(first);
    expect(graphFocusWrapTarget(focusable, trailing, false)).toBe(first);
    expect(graphFocusWrapTarget([], heading, true)).toBeUndefined();
  });

  it("names connected items by their content so same-type neighbors stay distinguishable", () => {
    expect(graphNeighborLabel({ label: "Memory: coding rule", content: "Use  type imports\nfor types" }, { kind: "memory", id: "m1" })).toBe("Use type imports for types");
    expect(graphNeighborLabel({ label: "Memory: coding rule", summary: "Prefer readonly fields" }, { kind: "memory", id: "m2" })).toBe("Prefer readonly fields");
    const long = graphNeighborLabel({ label: "Memory", content: "x".repeat(200) }, { kind: "memory", id: "m3" });
    expect(long).toHaveLength(80);
    expect(long.endsWith("…")).toBe(true);
    expect(graphNeighborLabel({ label: "Audit: memory saved" }, { kind: "audit_event", id: "a1" })).toBe("Audit: memory saved");
    expect(graphNeighborLabel(undefined, { kind: "audit_event", id: "a2" })).toMatch(/: a2$/);
  });

  it("accumulates rapid zoom increments from the latest target and clamps the range", () => {
    let viewport = { zoom: 1, panX: 0, panY: 0 };
    for (let index = 0; index < 3; index += 1) viewport = graphZoomTarget(viewport, 1.15);
    expect(viewport.zoom).toBeCloseTo(1.15 ** 3);
    expect(graphZoomTarget({ zoom: 2.9, panX: 0, panY: 0 }, 2).zoom).toBe(3);
    expect(graphZoomTarget({ zoom: 0.6, panX: 0, panY: 0 }, 0.5).zoom).toBe(0.5);
  });

  it("applies wheel zoom immediately and toggles the neighborhood without re-rendering the inspector", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const transition = { start: vi.fn(), cancel: vi.fn(), finish: vi.fn() };
    const context = createContext({ URLSearchParams, createGraphTransition: () => transition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const viewportUpdates = vi.fn();
    context.updateViewport = viewportUpdates;
    context.window = { matchMedia: () => ({ matches: false }) };
    runInContext("zoom2D(1.15, false); zoom2D(1.15, false)", context);
    expect(transition.finish).toHaveBeenCalledTimes(2);
    expect(transition.start).not.toHaveBeenCalled();
    expect(viewportUpdates).toHaveBeenCalledTimes(2);
    expect(runInContext("state.zoom", context)).toBeCloseTo(1.15 ** 2);
    runInContext("zoom2D(1.2)", context);
    expect(transition.start).toHaveBeenCalledOnce();

    const step = transition.start.mock.calls[0]![0] as (progress: number) => void;
    step(0.25);
    transition.finish.mockImplementationOnce(() => step(1));
    runInContext("zoom2D(1.2)", context);
    (transition.start.mock.calls[1]![0] as (progress: number) => void)(1);
    expect(runInContext("state.zoom", context)).toBeCloseTo(1.15 ** 2 * 1.2 ** 2);

    const neighborhood = { textContent: "Explore this neighborhood" };
    const inspector = {
      querySelector: (selector: string) => (selector === "[data-graph-neighborhood]" ? neighborhood : null),
    };
    const focusControl = { textContent: "" };
    context.document = { getElementById: (id: string) => (id === "graph-inspector" ? inspector : focusControl) };
    for (const name of ["renderGraph", "renderList", "frameGraph", "updateGraphStatus"]) context[name] = vi.fn();
    context.renderInspector = vi.fn();
    runInContext("state.selected = { kind: 'memory', id: 'm1' }; state.entityDetails = { entity: state.selected, edges: [] }; toggleFocus()", context);
    expect(context.renderInspector).not.toHaveBeenCalled();
    expect(neighborhood.textContent).toBe("Show category graph");
    expect(runInContext("state.focused", context)).toBe(true);
    runInContext("toggleFocus()", context);
    expect(neighborhood.textContent).toBe("Explore this neighborhood");
  });

  it.each(["succeeds", "fails"])("moves focus to the inspector before replacing a neighbor control when loading %s", async outcome => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const neighborButton = {};
    let text = "";
    const document: { activeElement: unknown; getElementById: (id: string) => unknown } = {
      activeElement: neighborButton,
      getElementById: id => (id === "graph-inspector" ? inspector : id === "graph-selection-status" ? announcer : { querySelectorAll: () => [] }),
    };
    const announcer = { textContent: "" };
    const inspector = {
      focus: vi.fn(() => { document.activeElement = inspector; }),
      contains: (element: unknown) => element === inspector,
      get textContent() { return text; },
      set textContent(value: string) {
        if (document.activeElement === neighborButton) document.activeElement = undefined;
        text = value;
      },
    };
    context.document = document;
    let settle!: () => void;
    context.apiRequest = () => new Promise((resolve, reject) => {
      settle = () => outcome === "fails" ? reject(new Error("offline")) : resolve({ entity: {}, neighbors: [], edges: [] });
    });
    for (const name of ["renderGraph", "renderList", "frameGraph", "updateGraphStatus", "updateSelectionControls", "updateGraphListSelection", "renderInspector"]) context[name] = vi.fn();
    const pending = runInContext("selectNode({ kind: 'memory', id: 'm1', label: 'decision', content: 'Use SQLite' }, 'inspector')", context);
    expect(document.activeElement).toBe(inspector);
    const elsewhere = {};
    if (outcome === "succeeds") document.activeElement = elsewhere;
    settle();
    await pending;
    expect(document.activeElement).toBe(outcome === "succeeds" ? elsewhere : inspector);
    expect(inspector.focus).toHaveBeenCalledOnce();
    expect(announcer.textContent).toBe(outcome === "succeeds" ? "Showing details for Use SQLite" : "Could not load node details: offline");
  });

  it.each(["succeeds", "fails"])("settles a load superseded by a relationship edit when the refresh %s", async outcome => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    context.document = { getElementById: () => ({}), querySelectorAll: () => [] };
    const setStatus = vi.fn();
    context.keepFocus = (update: () => void) => update();
    for (const name of ["renderGraph", "renderList", "resetInspector", "frameGraph", "updateGraphStatus", "updateFilterFeedback"]) context[name] = vi.fn();
    context.setStatus = setStatus;
    const graph = (id: string) => ({ nodes: [{ kind: "memory", id }], edges: [], truncated: false });
    const loads: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
    let save!: (value: unknown) => void;
    context.apiRequest = (path: string) => new Promise((resolve, reject) => {
      if (path.startsWith("/api/graph?")) loads.push({ resolve, reject });
      else save = resolve;
    });
    const edit = runInContext("mutateRelationship({}, false)", context);
    const cleared = runInContext("loadGraph()", context);
    save({});
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    loads[0]!.resolve(graph("before-edit"));
    await cleared;
    expect(runInContext("state.loadStatus", context)).toBe("loading");
    if (outcome === "fails") loads[1]!.reject(new Error("offline"));
    else loads[1]!.resolve(graph("after-edit"));
    await edit;
    expect(runInContext("state.loadStatus", context)).toBe(outcome === "fails" ? "error" : "ready");
    expect(runInContext("state.nodes.map(node => node.id).join()", context)).toBe(outcome === "fails" ? "" : "after-edit");
    expect(setStatus).toHaveBeenLastCalledWith(expect.stringContaining(outcome === "fails" ? "Graph unavailable: offline" : "Manual relationship saved"), outcome === "fails" ? "error" : "success");
  });

  it.each(["succeeds", "fails"])("opens a followed neighbor's neighborhood after a relationship save when the graph refresh %s", async outcome => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const announcer = { textContent: "" };
    context.document = {
      getElementById: (id: string) => (id === "graph-selection-status" ? announcer : { focus: vi.fn(), querySelectorAll: () => [] }),
      querySelectorAll: () => [],
    };
    context.keepFocus = (update: () => void) => update();
    for (const name of ["renderGraph", "renderList", "frameGraph", "updateGraphStatus", "updateSelectionControls", "updateGraphListSelection", "renderInspector", "setStatus"]) context[name] = vi.fn();
    const requests: { path: string; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
    context.apiRequest = (path: string) => new Promise((resolve, reject) => requests.push({ path, resolve, reject }));
    const tag = { kind: "tag", id: "t1" };
    runInContext("state.loadStatus = 'ready'; state.exploration = 'memory'; state.nodes = [{ kind: 'tag', id: 't1' }]", context);
    const detail = { entity: tag, neighbors: [], edges: [] };
    runInContext("state.selected = { kind: 'memory', id: 'm1', label: 'Previous item' }", context);
    announcer.textContent = "Showing details for Previous item";
    const edit = runInContext("mutateRelationship({}, false)", context);
    const selection = runInContext("selectNode({ kind: 'tag', id: 't1', label: 'Storage' }, 'inspector')", context);
    expect(announcer.textContent).toBe("");
    requests[0]!.resolve({});
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    requests[1]!.resolve(detail);
    await selection;
    if (outcome === "fails") requests[2]!.reject(new Error("offline"));
    else requests[2]!.resolve({ nodes: [tag], edges: [], truncated: false });
    requests[3]!.resolve(detail);
    await edit;
    expect(runInContext("state.focused", context)).toBe(true);
    expect(runInContext("visibleGraph().nodes.map(node => node.id).join()", context)).toBe("t1");
    expect(context.frameGraph).toHaveBeenCalledOnce();
    expect(announcer.textContent).toBe("Showing details for Storage");
    expect(context.setStatus).toHaveBeenLastCalledWith(expect.stringContaining(outcome === "fails" ? "could not refresh: offline" : "Manual relationship saved"), outcome === "fails" ? "error" : "success");
  });

  it("fits the hidden 2D view when the drawing changes in 3D, but not when only moving the camera", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    context.renderer = { focusNode: vi.fn(), resetView: vi.fn() };
    context.layoutGraphNodes = () => new Map([["memory:m1", { x: 400, y: 300 }], ["memory:m2", { x: 600, y: 400 }]]);
    runInContext(`
      Object.assign(state, { renderMode: "3d", graph3d: renderer, panX: 9000, panY: 9000, zoom: 3 });
      state.selected = { kind: "memory", id: "m1" };
      frameGraph(true);
    `, context);
    expect(runInContext("state.panX", context)).toBe(9000);
    const controls = new Map<string, () => void>();
    context.document = { getElementById: (id: string) => ({ addEventListener: (type: string, listener: () => void) => controls.set(`${id}:${type}`, listener) }) };
    context.window = { addEventListener: vi.fn() };
    runInContext("setupPanAndZoom()", context);
    controls.get("graph-reset-view:click")!();
    expect(context.renderer.resetView).toHaveBeenCalledExactlyOnceWith(true);
    expect(runInContext("state.panX", context)).toBe(9000);
    runInContext("frameGraph()", context);
    expect(context.renderer.resetView).toHaveBeenCalledTimes(2);
    const expected = graph2DFrame([{ x: 400, y: 300 }, { x: 600, y: 400 }]);
    expect(runInContext("({ zoom: state.zoom, panX: state.panX, panY: state.panY })", context)).toEqual(expected);
  });

  it("keeps focus on a list row that was already redrawn while its details were loading", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const node = { kind: "memory", id: "m1", label: "Storage" };
    const body = {};
    const makeRow = () => {
      const row = { dataset: node, focus: () => { document.activeElement = row; } };
      return row;
    };
    let row = makeRow();
    const other = { focus: vi.fn(), contains: () => false, querySelectorAll: () => [] };
    const document: { activeElement: unknown; getElementById: () => unknown; querySelectorAll: (selector: string) => unknown[] } = {
      activeElement: row,
      getElementById: () => other,
      querySelectorAll: selector => (selector.startsWith("#graph-list") ? [row] : []),
    };
    context.document = document;
    for (const name of ["renderGraph", "frameGraph", "updateGraphStatus", "updateSelectionControls", "updateGraphListSelection", "renderInspector"]) context[name] = vi.fn();
    context.renderList = () => {
      if (document.activeElement === row) document.activeElement = body;
      row = makeRow();
    };
    let settle!: (value: unknown) => void;
    context.apiRequest = () => new Promise(resolve => { settle = resolve; });
    runInContext("state.focused = true", context);
    const selection = runInContext("selectNode({ kind: 'memory', id: 'm1', label: 'Storage' }, 'list')", context);
    runInContext("keepFocus(renderList)", context);
    settle({ entity: node, neighbors: [], edges: [] });
    await selection;
    expect(context.renderInspector).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(row);
  });

  it("disables centering while the selected item is outside the drawn category", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const elements = new Map<string, { disabled: boolean; hidden: boolean; classList: object; setAttribute: () => void }>();
    context.document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, { disabled: false, hidden: false, classList: { toggle: vi.fn() }, setAttribute: vi.fn() });
        return elements.get(id);
      },
    };
    runInContext(`state.exploration = "memory"; state.selected = { kind: "tag", id: "t1" };
      state.nodes = [{ kind: "memory", id: "m1" }, state.selected];
      state.entityDetails = { entity: state.selected, neighbors: [], edges: [] };
      state.focused = true; updateSelectionControls()`, context);
    expect(elements.get("graph-center-selection")!.disabled).toBe(false);
    runInContext("state.focused = false; updateSelectionControls()", context);
    expect(elements.get("graph-center-selection")!.disabled).toBe(true);
    expect(elements.get("graph-details-toggle")!.disabled).toBe(false);
  });

  it.each([
    { from: "inspector control", hidden: false, lands: "inspector" },
    { from: "inspector control", hidden: true, lands: "title" },
    { from: "redrawn node", hidden: false, lands: "replacement" },
    { from: "removed node", hidden: false, lands: "title" },
    { from: "elsewhere", hidden: false, lands: "elsewhere" },
  ])("keeps focus in the workspace when a re-render replaces $from (inspector hidden: $hidden)", async ({ from, hidden, lands }) => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    const body = { name: "body" };
    const focusable = (name: string, dataset = {}) => {
      const element = { name, dataset, focus: () => { document.activeElement = element; } };
      return element;
    };
    const node = { kind: "memory", id: "m1" };
    const control = focusable("inspector control");
    const drawn = focusable("drawn", node);
    const title = focusable("title");
    let inspectorChildren: unknown[] = [control];
    let drawnNodes = [drawn];
    const inspector = Object.assign(focusable("inspector"), {
      hidden: false,
      contains: (element: unknown) => element === inspector || inspectorChildren.includes(element),
    });
    const document: { activeElement: { name: string }; getElementById: (id: string) => unknown; querySelectorAll: (selector: string) => unknown[] } = {
      activeElement: from === "inspector control" ? control : from === "elsewhere" ? focusable("elsewhere") : drawn,
      getElementById: id => (id === "graph-inspector" ? inspector : title),
      querySelectorAll: selector => (selector.startsWith("#graph-canvas") ? drawnNodes : []),
    };
    context.document = document;
    context.keepFocus(() => {
      if (from !== "elsewhere") document.activeElement = body;
      inspectorChildren = [];
      inspector.hidden = hidden;
      drawnNodes = from === "removed node" ? [] : [focusable("replacement", node)];
    });
    expect(document.activeElement.name).toBe(lands);
  });

  it("returns focus to the opener when a relationship form is cancelled", () => {
    vi.stubGlobal("document", { createElement: (tag: string) => new EditorElement(tag) });
    const container = new EditorElement("div");
    const opener = new EditorElement("button");
    const node = { kind: "memory", id: "m1" };
    renderRelationshipEditor(container as Parameters<typeof renderRelationshipEditor>[0], node, [], undefined, false, vi.fn(), opener);
    void container.descendants("button").find(button => button.textContent === "Cancel")!.fire("click");
    expect(container.children).toHaveLength(0);
    expect(opener.focus).toHaveBeenCalledOnce();
  });

  it("keeps checkbox drafts separate, applies repeated filters, and clears both drafts and submitted filters", async () => {
    const source = await readFile(new URL("../../../apps/review-ui/public/graph.js", import.meta.url), "utf8");
    const context = createContext({ URLSearchParams, createGraphTransition, graph2DFrame });
    runInContext(source.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
    type Event = { key?: string; preventDefault: () => void };
    class FilterElement {
      value = "";
      checked = false;
      textContent = "";
      hidden = false;
      disabled = false;
      attributes = new Map<string, string>();
      dataset = { state: "" };
      listeners = new Map<string, (event: Event) => void>();
      focus = vi.fn();
      setAttribute(name: string, value: string) { this.attributes.set(name, value); }
      addEventListener(name: string, listener: (event: Event) => void) { this.listeners.set(name, listener); }
      querySelectorAll(_selector: string): FilterElement[] { return []; }
    }
    const elements = new Map<string, FilterElement>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, new FilterElement());
      return elements.get(id)!;
    };
    const makeInput = (value: string) => Object.assign(new FilterElement(), { value });
    const kinds = ["memory", "tag"].map(makeInput);
    const relationships = ["supports", "tagged_with"].map(makeInput);
    element("graph-kinds").querySelectorAll = () => kinds.filter(input => input.checked);
    element("graph-relationships").querySelectorAll = () => relationships.filter(input => input.checked);
    element("graph-filters").querySelectorAll = () => [...kinds, ...relationships];
    element("graph-filter-panel").hidden = true;
    context.document = { getElementById: element, querySelectorAll: () => [] };
    const request = vi.fn(async (_path: string, _options?: unknown) => ({ nodes: [], edges: [], truncated: false }));
    context.apiRequest = request;
    context.keepFocus = (update: () => void) => update();
    for (const name of ["renderGraph", "renderList", "resetInspector"]) context[name] = vi.fn();
    runInContext("setupGraphFilters()", context);
    const fire = (id: string, name: string, key?: string) =>
      element(id).listeners.get(name)!({ ...(key ? { key } : {}), preventDefault: vi.fn() });

    fire("graph-filter-toggle", "click");
    expect(element("graph-filter-panel").hidden).toBe(false);
    expect(element("graph-filter-toggle").attributes.get("aria-expanded")).toBe("true");
    fire("graph-filter-panel", "keydown", "Escape");
    expect(element("graph-filter-panel").hidden).toBe(true);
    expect(element("graph-filter-toggle").attributes.get("aria-expanded")).toBe("false");
    expect(element("graph-filter-toggle").focus).toHaveBeenCalledOnce();

    element("graph-search").value = "cache & token";
    kinds.forEach(input => { input.checked = true; });
    relationships.forEach(input => { input.checked = true; });
    fire("graph-filters", "input");
    expect(request).not.toHaveBeenCalled();
    expect(element("graph-filter-summary").textContent).toBe("No filters applied.");
    expect(element("graph-filter-draft").hidden).toBe(false);
    fire("graph-filters", "submit");
    await Promise.resolve();
    const query = new URLSearchParams(request.mock.calls[0]?.[0]?.split("?")[1]);
    expect(query.get("search")).toBe("cache & token");
    expect(query.getAll("kind")).toEqual(["memory", "tag"]);
    expect(query.getAll("relationshipType")).toEqual(["supports", "tagged_with"]);
    expect(element("graph-filter-summary").textContent).toContain("Showing: Saved memories, Tags");
    expect(element("graph-filter-toggle").textContent).toBe("Filters (4)");
    expect(element("graph-filter-draft").hidden).toBe(true);

    element("graph-search").value = "unapplied draft";
    fire("graph-filters", "input");
    expect(element("graph-filter-summary").textContent).toContain('Search: "cache & token"');
    expect(element("graph-filter-draft").hidden).toBe(false);
    await runInContext("loadGraph()", context);
    await runInContext("mutateRelationship({}, false)", context);
    expect(request).toHaveBeenLastCalledWith(`/api/graph?${query}`);
    expect(element("graph-search").value).toBe("unapplied draft");
    expect(element("graph-filter-draft").hidden).toBe(false);
    fire("graph-clear-filters", "click");
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("/api/graph?limit=500");
    expect([...kinds, ...relationships].every(input => !input.checked)).toBe(true);
    expect(element("graph-search").value).toBe("");
    expect(element("graph-search").focus).toHaveBeenCalledOnce();
    expect(element("graph-filter-summary").textContent).toBe("No filters applied.");
    expect(element("graph-filter-draft").hidden).toBe(true);
    expect(element("graph-clear-filters").hidden).toBe(true);
  });

  it("creates outgoing links and validates correction rationale while keeping failed drafts editable", async () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new EditorElement(tag),
      getElementById: () => ({ options: [{ value: "related_to", textContent: "Related to" }, { value: "conflicts_with", textContent: "Conflicts with" }] }),
    });
    const container = new EditorElement("div");
    const source = { kind: "memory", id: "m1" };
    const target = { kind: "candidate", id: "c1", label: "Candidate" };
    const submit = vi.fn().mockRejectedValue(new Error("Daemon unavailable."));
    renderRelationshipEditor(container as Parameters<typeof renderRelationshipEditor>[0], source, [target], undefined, false, submit);
    const form = container.descendants("form")[0]!;
    const [targetSelect, typeSelect] = container.descendants("select");
    targetSelect!.value = graphRefKey(target);
    typeSelect!.value = "conflicts_with";
    await typeSelect!.fire("change");
    const rationale = container.descendants("textarea")[0]!;
    expect(rationale.required).toBe(true);
    rationale.value = "  ";
    await form.fire("submit");
    expect(submit).not.toHaveBeenCalled();
    rationale.value = "The candidate contradicts this rule.";
    await form.fire("submit");
    expect(submit).toHaveBeenCalledWith({ source, target: { kind: "candidate", id: "c1" }, type: "conflicts_with", rationale: rationale.value }, false);
    expect(container.descendants("fieldset")[0]!.disabled).toBe(false);
    expect(rationale.value).toBe("The candidate contradicts this rule.");
    expect(container.descendants("p").some(item => item.textContent.includes("Daemon unavailable."))).toBe(true);
  });

  it("preserves incoming link direction when overriding and submits removal by identity", async () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new EditorElement(tag),
      getElementById: () => ({ options: [{ value: "supersedes", textContent: "Supersedes" }] }),
    });
    const edge = {
      id: "inferred-link", source: { kind: "memory", id: "new" }, target: { kind: "memory", id: "old" },
      type: "supersedes", origin: "inferred" as const, confidence: 1, rationale: "Original inference.",
    };
    for (const remove of [false, true]) {
      const container = new EditorElement("div");
      const submit = vi.fn().mockResolvedValue(undefined);
      renderRelationshipEditor(container as Parameters<typeof renderRelationshipEditor>[0], edge.target, [], edge, remove, submit);
      const rationale = container.descendants("textarea")[0]!;
      expect(rationale.required).toBe(true);
      rationale.value = "Confirmed correction.";
      await container.descendants("form")[0]!.fire("submit");
      expect(submit).toHaveBeenCalledWith(remove
        ? { relationshipId: edge.id, rationale: rationale.value }
        : { source: edge.source, target: edge.target, type: edge.type, rationale: rationale.value }, remove);
    }
  });

  it("keeps node references distinct across kinds and lays out each node deterministically", () => {
    const nodes = [
      { kind: "memory", id: "same" },
      { kind: "candidate", id: "same" },
      { kind: "tag", id: "tag_1" },
    ];
    const first = layoutGraphNodes(nodes);
    const second = layoutGraphNodes(nodes);

    expect(first.size).toBe(3);
    expect(first.get(graphRefKey(nodes[0]!))).toEqual(second.get(graphRefKey(nodes[0]!)));
    expect(first.get(graphRefKey(nodes[0]!))).not.toEqual(first.get(graphRefKey(nodes[1]!)));
    expect(layoutGraphNodes([nodes[0]!]).get(graphRefKey(nodes[0]!))).toEqual({ x: 500, y: 350 });
  });

  it("encodes search and preserves repeated node and relationship filters", () => {
    const query = new URLSearchParams(buildGraphQuery("  cache & token  ", ["memory", "tag"], ["related_to", "tagged_with"]));

    expect(query.get("search")).toBe("cache & token");
    expect(query.getAll("kind")).toEqual(["memory", "tag"]);
    expect(query.getAll("relationshipType")).toEqual(["related_to", "tagged_with"]);
    expect(query.get("limit")).toBe("500");
  });

  it("keeps relationship arrow tips outside selected and unselected target nodes", () => {
    const edge = {
      source: { kind: "memory", id: "source" },
      target: { kind: "memory", id: "target" },
    };
    const positions = new Map([
      [graphRefKey(edge.source), { x: 0, y: 0 }],
      [graphRefKey(edge.target), { x: 100, y: 0 }],
    ]);

    expect(graphEdgeCoordinates(edge, positions, edge.target)?.x2).toBe(88);
    expect(graphEdgeCoordinates(edge, positions)?.x2).toBe(91);
  });

  it("renders relationship type and origin as explicit graph provenance", () => {
    const edge = {
      source: { kind: "candidate", id: "cand_1" },
      target: { kind: "audit_event", id: "audit_1" },
      type: "derived_from",
      origin: "derived",
      confidence: 1,
      rationale: "Candidate approval was recorded.",
      createdAt: "2026-05-08T00:00:00.000Z",
    } as const;

    expect(graphEdgeClass(edge)).toContain("graph-edge-origin-derived");
    expect(graphEdgeClass(edge)).toContain("graph-edge-type-derived_from");
    expect(graphRelationshipDescription(edge, edge.source)).toEqual({
      label: "Outgoing derived from: audit_event: audit_1",
      provenance: "derived, 100% confidence",
      rationale: "Candidate approval was recorded.",
      createdAt: "2026-05-08T00:00:00.000Z",
    });
  });

  it("uses one SVG scale when converting pointer motion to pan deltas", () => {
    expect(graphPanDelta(60, 60, 600, 560)).toEqual({ x: 100, y: 100 });
  });

  it("updates pressed state on existing list buttons when selection changes", () => {
    const buttons = [
      { dataset: { kind: "memory", id: "one" }, setAttribute: vi.fn() },
      { dataset: { kind: "candidate", id: "one" }, setAttribute: vi.fn() },
    ];
    const originalButtons = [...buttons];

    updateGraphListSelection(buttons, { kind: "candidate", id: "one" });

    expect(buttons[0]!.setAttribute).toHaveBeenCalledWith("aria-pressed", "false");
    expect(buttons[1]!.setAttribute).toHaveBeenCalledWith("aria-pressed", "true");
    expect(buttons[0]).toBe(originalButtons[0]);
    expect(buttons[1]).toBe(originalButtons[1]);
  });

  it("reports counts and truncation for the currently visible graph", () => {
    expect(graphStatus(2, 3, true)).toEqual({
      message: "2 nodes, 3 relationships — results limited.",
      kind: "",
    });
    expect(graphStatus(0, 0, false)).toEqual({
      message: "No graph entities match these filters.",
      kind: "empty",
    });
  });

  it("switches renderers without losing filters, selection, inspector details, or neighborhood focus", () => {
    const node = { kind: "memory", id: "m1" };
    const neighbor = { kind: "candidate", id: "c1" };
    const edge = {
      source: node,
      target: neighbor,
      type: "supports",
      origin: "manual" as const,
      confidence: 1,
      rationale: "Confirmed.",
    };
    const graphState = {
      renderMode: "2d",
      filters: { search: "cache", kinds: ["memory"], relationshipTypes: ["supports"] },
      nodes: [node, neighbor],
      edges: [edge],
      selected: node,
      entityDetails: { entity: node, neighbors: [neighbor], edges: [edge] },
      focused: true,
    };

    const in3d = graphStateAfterRendererSwitch(graphState, "3d");
    const backIn2d = graphStateAfterRendererSwitch(in3d, "2d");
    expect(graphStateAfterRendererSwitch(in3d, "3d")).toBe(in3d);
    expect(in3d.filters).toBe(graphState.filters);
    expect(in3d.selected).toBe(node);
    expect(in3d.focused).toBe(true);
    expect(visibleGraphState(in3d)).toEqual({ nodes: [node, neighbor], edges: [edge] });
    expect(backIn2d.filters).toBe(graphState.filters);
    expect(backIn2d.selected).toBe(node);
    expect(backIn2d.focused).toBe(true);
  });

  it("shows only the active renderer", () => {
    expect(graphRendererVisibility("2d")).toEqual({
      renderSvg: true,
      svgHidden: false,
      svgDisplay: "block",
      graph3dHidden: true,
      graph3dDisplay: "none",
    });
    expect(graphRendererVisibility("3d")).toEqual({
      renderSvg: false,
      svgHidden: true,
      svgDisplay: "none",
      graph3dHidden: false,
      graph3dDisplay: "block",
    });
  });

  it("falls back to the accessible graph with a visible initialization error", () => {
    expect(graphRendererFallback(new Error("WebGL unavailable"))).toEqual({
      renderMode: "2d",
      message: "3D graph unavailable: WebGL unavailable The 2D graph and list remain available.",
    });
    expect(graphRendererFallback("unknown error").message).toContain("unknown error");
  });

  it("does not mount an obsolete asynchronous 3D initialization", async () => {
    let resolveModule: ((module: { renderer: string }) => void) | undefined;
    let current = true;
    const loadModule = () => new Promise<{ renderer: string }>(resolve => { resolveModule = resolve; });
    const mount = vi.fn();
    const pending = initializeGraphRenderer(loadModule, () => current, mount);

    current = false;
    resolveModule!({ renderer: "three" });
    await expect(pending).resolves.toBeUndefined();
    expect(mount).not.toHaveBeenCalled();
  });

  it("propagates renderer initialization errors for the UI recovery path", async () => {
    const mount = vi.fn();
    await expect(initializeGraphRenderer(
      () => Promise.reject(new Error("WebGL unavailable")),
      () => true,
      mount,
    )).rejects.toThrow("WebGL unavailable");
    expect(mount).not.toHaveBeenCalled();
  });

  it("disposes the 3D renderer when returning to the fallback", () => {
    const renderer = { destroy: vi.fn() };
    disposeGraphRenderer(renderer);
    disposeGraphRenderer(undefined);
    expect(renderer.destroy).toHaveBeenCalledOnce();
  });

  it("removes graph edges and nodes before disposing meshes and their resources", () => {
    const nodeMesh = { dispose: vi.fn() };
    const edgeObject = {};
    const geometry = { dispose: vi.fn() };
    const material = { dispose: vi.fn() };
    const scene = { remove: vi.fn() };

    clearGraphObjects(scene, [nodeMesh, edgeObject], [nodeMesh], [geometry, material]);

    expect(scene.remove.mock.calls).toEqual([[nodeMesh], [edgeObject]]);
    expect(nodeMesh.dispose).toHaveBeenCalledOnce();
    expect(geometry.dispose).toHaveBeenCalledOnce();
    expect(material.dispose).toHaveBeenCalledOnce();
  });

  it("suppresses selection for multi-pointer, dragged, and canceled gestures", () => {
    const guard = createGraphPointerSelectionGuard();

    guard.pointerDown(1, 10, 10);
    guard.pointerDown(2, 20, 20);
    expect(guard.pointerUp(2, 20, 20)).toBe(false);
    expect(guard.pointerUp(1, 10, 10)).toBe(false);

    guard.pointerDown(3, 10, 10);
    guard.pointerMove(3, 20, 20);
    expect(guard.pointerUp(3, 20, 20)).toBe(false);

    guard.pointerDown(4, 10, 10);
    guard.pointerCancel(4);
    expect(guard.pointerUp(4, 10, 10)).toBe(false);

    guard.pointerDown(5, 10, 10);
    expect(guard.pointerUp(5, 10, 10)).toBe(true);
  });

  it("clears stale tooltip content when the graph resets", () => {
    const tooltip = { hidden: false, textContent: "Old node label" };

    clearGraphTooltip(tooltip);

    expect(tooltip).toEqual({ hidden: true, textContent: "" });
  });

  it("starts unselected keyboard navigation at the first or last node", () => {
    expect(graph3dNavigationIndex(-1, 500, 1)).toBe(0);
    expect(graph3dNavigationIndex(-1, 500, -1)).toBe(499);
    expect(graph3dNavigationIndex(0, 500, -1)).toBe(499);
    expect(graph3dNavigationIndex(499, 500, 1)).toBe(0);
    expect(graph3dNavigationIndex(-1, 0, -1)).toBeUndefined();
  });

  it("respects reduced motion and distinguishes all relationship origins without color alone", () => {
    expect(graph3dMotionSettings(true)).toEqual({
      enableDamping: false,
      autoRotate: false,
      rotateSpeed: 0.65,
    });
    expect(graph3dMotionSettings(false).autoRotate).toBe(false);
    expect(graph3dEdgeStyle("inferred")).toEqual({ color: "#6366f1" });
    expect(graph3dEdgeStyle("manual")).toEqual({ color: "#16a34a", dashSize: 8, gapSize: 5 });
    expect(graph3dEdgeStyle("derived")).toEqual({ color: "#f59e0b", dashSize: 2, gapSize: 4 });
  });

  it("recognizes unchanged graph data to preserve 3D layout and scene objects during selection", () => {
    const node = { kind: "memory", id: "m1" };
    const edge = { source: node, target: { kind: "candidate", id: "c1" } };
    expect(graphDataUnchanged([node], [edge], [node], [edge])).toBe(true);
    expect(graphDataUnchanged([node], [edge], [node], [{ ...edge }])).toBe(false);
    expect(graphDataUnchanged([node], [edge], [], [edge])).toBe(false);
  });

  it("places linked nodes in deterministic 3D space for the 500-entity interaction target", () => {
    const nodes = Array.from({ length: 500 }, (_, index) => ({ kind: "memory", id: `m${index}` }));
    const edges = nodes.map((node, index) => ({
      source: node,
      target: nodes[(index + 1) % nodes.length]!,
    }));
    const linked = layoutGraphNodes3D(nodes.slice(0, 2), [edges[0]!]);
    const unlinked = layoutGraphNodes3D(nodes.slice(0, 2), []);
    const linkedSource = linked.get(graphRefKey(nodes[0]!))!;
    const linkedTarget = linked.get(graphRefKey(nodes[1]!))!;
    const unlinkedSource = unlinked.get(graphRefKey(nodes[0]!))!;
    const unlinkedTarget = unlinked.get(graphRefKey(nodes[1]!))!;
    const distance = (left: typeof linkedSource, right: typeof linkedTarget) =>
      Math.hypot(left.x - right.x, left.y - right.y, left.z - right.z);
    const layout = layoutGraphNodes3D(nodes, edges);
    const repeated = layoutGraphNodes3D(nodes, edges);

    expect(layout.size).toBe(500);
    expect(distance(linkedSource, linkedTarget)).toBeLessThan(distance(unlinkedSource, unlinkedTarget));
    expect(layout.get(graphRefKey(nodes[127]!))).toEqual(repeated.get(graphRefKey(nodes[127]!)));
    expect([...layout.values()].every(point => Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z))).toBe(true);
  });
});
