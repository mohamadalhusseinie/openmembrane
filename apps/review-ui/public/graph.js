import { disposeGraphRenderer, initializeGraphRenderer } from "./graph3d-lifecycle.js";
import { createGraphTransition, graph2DFrame } from "./graph-navigation.js";

const svgNamespace = "http://www.w3.org/2000/svg";

const graphKindLabels = {
  memory: "Saved memories", candidate: "Memory proposals", audit_event: "Activity events",
  diagnostic: "Diagnostics", session: "Source sessions", tag: "Tags",
};
const graphRelationshipLabels = {
  related_to: "Related to", supports: "Supports", depends_on: "Depends on",
  conflicts_with: "Conflicts with", duplicate_of: "Duplicate of",
  supersedes: "Supersedes (replaces)", derived_from: "Derived from", tagged_with: "Tagged with",
};

export function graphFilterSummary(filters) {
  const parts = [];
  if (filters.search.trim()) parts.push(`Search: "${filters.search.trim()}"`);
  if (filters.kinds.length) parts.push(`Showing: ${filters.kinds.map(kind => graphKindLabels[kind]).join(", ")}`);
  if (filters.relationshipTypes.length) parts.push(`Connections: ${filters.relationshipTypes.map(type => graphRelationshipLabels[type]).join(", ")}`);
  return parts.length ? parts.join(" · ") : "No filters applied.";
}

export function graphRefKey(ref) {
  return JSON.stringify([ref.kind, ref.id]);
}

export function graphStateAfterRendererSwitch(graphState, renderMode) {
  if (graphState.renderMode === renderMode) return graphState;
  return { ...graphState, renderMode };
}

export function graphRendererVisibility(renderMode) {
  const use3d = renderMode === "3d";
  return {
    renderSvg: !use3d,
    svgHidden: use3d,
    svgDisplay: use3d ? "none" : "block",
    graph3dHidden: !use3d,
    graph3dDisplay: use3d ? "block" : "none",
  };
}

export function graphRendererFallback(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    renderMode: "2d",
    message: `3D graph unavailable: ${message} The 2D graph and list remain available.`,
  };
}

export function visibleGraphState(graphState) {
  if (graphState.focused && graphState.entityDetails) {
    return {
      nodes: [graphState.entityDetails.entity, ...graphState.entityDetails.neighbors],
      edges: graphState.entityDetails.edges,
    };
  }
  const scope = graphState.exploration;
  const nodes = graphState.nodes.filter(node =>
    (!scope || scope === "all" || scope === "overview" ||
      (scope === "evidence" ? !["memory", "candidate"].includes(node.kind) : node.kind === scope)) &&
    (graphState.memoryType === undefined || (node.type ?? "") === graphState.memoryType));
  const keys = new Set(nodes.map(graphRefKey));
  return { nodes, edges: graphState.edges.filter(edge => keys.has(graphRefKey(edge.source)) && keys.has(graphRefKey(edge.target))) };
}

export function graphKnowledgeOverview(nodes) {
  const saved = nodes.filter(node => node.kind === "memory");
  const proposals = nodes.filter(node => node.kind === "candidate");
  const types = new Map();
  saved.forEach(node => types.set(node.type ?? "", (types.get(node.type ?? "") ?? 0) + 1));
  return {
    saved, proposals, evidenceCount: nodes.length - saved.length - proposals.length,
    memoryTypes: Array.from(types, ([type, count]) => ({ type, count }))
      .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)),
  };
}

export function buildGraphQuery(search, kinds, relationshipTypes) {
  const params = new URLSearchParams({ limit: "500" });
  if (search.trim()) params.set("search", search.trim());
  kinds.forEach(kind => params.append("kind", kind));
  relationshipTypes.forEach(type => params.append("relationshipType", type));
  return params.toString();
}

export function layoutGraphNodes(nodes) {
  const centerX = 500;
  const centerY = 350;
  const maxRadius = 300;
  const positions = new Map();
  nodes.forEach((node, index) => {
    const angle = index * 2.399963229728653;
    const radius = nodes.length < 2 ? 0 : maxRadius * Math.sqrt((index + 1) / nodes.length);
    positions.set(graphRefKey(node), {
      x: centerX + Math.cos(angle) * radius,
      y: centerY + Math.sin(angle) * radius,
    });
  });
  return positions;
}

export function graphEdgeCoordinates(edge, positions, selected) {
  const source = positions.get(graphRefKey(edge.source));
  const target = positions.get(graphRefKey(edge.target));
  if (!source || !target) return undefined;
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const distance = Math.hypot(dx, dy);
  const targetRadius = selected && graphRefKey(selected) === graphRefKey(edge.target) ? 10 : 7;
  if (distance <= targetRadius + 2) return undefined;
  return {
    x1: source.x,
    y1: source.y,
    x2: target.x - dx / distance * (targetRadius + 2),
    y2: target.y - dy / distance * (targetRadius + 2),
  };
}

export function graphPanDelta(deltaX, deltaY, width, height) {
  const scale = Math.min(width / 1000, height / 700);
  if (scale <= 0) return { x: 0, y: 0 };
  return { x: deltaX / scale, y: deltaY / scale };
}

export function graphStatus(nodeCount, edgeCount, truncated) {
  return nodeCount
    ? { message: `${nodeCount} nodes, ${edgeCount} relationships${truncated ? " — results limited" : ""}.`, kind: "" }
    : { message: "No graph entities match these filters.", kind: "empty" };
}

export function graphEdgeClass(edge) {
  return `graph-edge graph-edge-origin-${edge.origin} graph-edge-type-${edge.type}`;
}

export function graphNeighborLabel(neighbor, ref) {
  const text = (neighbor?.content || neighbor?.summary || "").replace(/\s+/g, " ").trim();
  if (text) return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
  return neighbor?.label ?? `${graphKindLabels[ref.kind] ?? ref.kind}: ${ref.id}`;
}

export function graphRelationshipDescription(edge, node) {
  const isSource = edge.source.kind === node.kind && edge.source.id === node.id;
  const neighbor = isSource ? edge.target : edge.source;
  return {
    label: `${isSource ? "Outgoing" : "Incoming"} ${edge.type.replaceAll("_", " ")}: ${neighbor.kind}: ${neighbor.id}`,
    provenance: `${edge.origin}, ${Math.round(edge.confidence * 100)}% confidence`,
    rationale: edge.rationale,
    createdAt: edge.createdAt,
  };
}

export function updateGraphListSelection(buttons, selected) {
  Array.from(buttons).forEach(button => {
    const isSelected = selected !== undefined &&
      button.dataset.kind === selected.kind && button.dataset.id === selected.id;
    button.setAttribute("aria-pressed", String(isSelected));
  });
}

const state = {
  nodes: [],
  edges: [],
  graphTruncated: false,
  selected: undefined,
  entityDetails: undefined,
  focused: false,
  pendingNeighborhood: false,
  zoom: 1,
  panX: 0,
  panY: 0,
  showList: false,
  renderMode: "2d",
  graph3d: undefined,
  rendererRequestId: 0,
  filters: { search: "", kinds: [], relationshipTypes: [] },
  requestId: 0,
  detailRequestId: 0,
  scene: undefined,
  mutating: false,
  exploration: "overview",
  memoryType: undefined,
  inspectorOpen: false,
  loadStatus: "loading",
  expanded: false,
  expansionAnimation: undefined,
};

const viewportTransition = createGraphTransition();
let restoreWorkspaceFocus;
let workspaceInertSiblings = [];

function getElement(id) {
  return document.getElementById(id);
}

function setStatus(message, kind = "") {
  const status = getElement("graph-status");
  status.textContent = message;
  status.dataset.state = kind;
}

function updateGraphStatus() {
  if (state.exploration === "overview") {
    setStatus(`Overview of ${state.nodes.length} loaded items and ${state.edges.length} connections${state.graphTruncated ? " — results limited" : ""}. Not project-wide totals.`);
    return;
  }
  const { nodes, edges } = visibleGraph();
  const truncated = state.focused && state.entityDetails
    ? state.entityDetails.truncated
    : state.graphTruncated;
  const status = graphStatus(nodes.length, edges.length, truncated);
  setStatus(status.message, status.kind);
}

function selectedValues(group) {
  return Array.from(group.querySelectorAll("input:checked"), input => input.value);
}

function currentGraphFilters() {
  return {
    search: getElement("graph-search").value,
    kinds: selectedValues(getElement("graph-kinds")),
    relationshipTypes: selectedValues(getElement("graph-relationships")),
  };
}

function graphQuery(filters) {
  return buildGraphQuery(filters.search, filters.kinds, filters.relationshipTypes);
}

function updateFilterFeedback() {
  const draft = currentGraphFilters();
  getElement("graph-filter-summary").textContent = graphFilterSummary(state.filters);
  getElement("graph-filter-draft").hidden = graphQuery(draft) === graphQuery(state.filters);
  getElement("graph-clear-filters").hidden = ![
    draft.search.trim(), ...draft.kinds, ...draft.relationshipTypes,
    state.filters.search.trim(), ...state.filters.kinds, ...state.filters.relationshipTypes,
  ].some(Boolean);
  const count = state.filters.kinds.length + state.filters.relationshipTypes.length;
  getElement("graph-filter-toggle").textContent = count ? `Filters (${count})` : "Filters";
}

function setupGraphFilters() {
  const form = getElement("graph-filters");
  const toggle = getElement("graph-filter-toggle");
  const panel = getElement("graph-filter-panel");
  const setExpanded = expanded => {
    panel.hidden = !expanded;
    toggle.setAttribute("aria-expanded", String(expanded));
  };
  toggle.addEventListener("click", () => setExpanded(panel.hidden));
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    setExpanded(false);
    toggle.focus();
  });
  form.addEventListener("input", updateFilterFeedback);
  form.addEventListener("change", updateFilterFeedback);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const filters = currentGraphFilters();
    state.exploration = filters.search.trim() || filters.kinds.length || filters.relationshipTypes.length ? "all" : "overview";
    state.memoryType = undefined;
    loadGraph(filters);
  });
  getElement("graph-clear-filters").addEventListener("click", () => {
    getElement("graph-search").value = "";
    form.querySelectorAll('input[type="checkbox"]').forEach(input => { input.checked = false; });
    getElement("graph-search").focus();
    state.exploration = "overview";
    state.memoryType = undefined;
    loadGraph(currentGraphFilters());
  });
}

async function apiRequest(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(typeof data.error === "string" ? data.error : "Request failed.");
    error.code = data.code;
    error.diagnosticId = data.diagnosticId;
    error.status = response.status;
    throw error;
  }
  return data;
}

function errorText(error) {
  return `${error.message}${error.diagnosticId ? ` (diagnostic: ${error.diagnosticId})` : ""}`;
}

function visibleGraph() {
  return visibleGraphState(state);
}

function motionDuration() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 240;
}

function frameGraph(selectionOnly = false, animate = true) {
  if (state.renderMode === "3d" && state.graph3d) {
    if (selectionOnly && state.selected) state.graph3d.focusNode(state.selected);
    else state.graph3d.resetView(animate);
    if (selectionOnly) return;
    // The drawing changed, so the hidden 2D view must fit it too before the user switches back.
    animate = false;
  }
  const positions = layoutGraphNodes(visibleGraph().nodes);
  const points = selectionOnly && state.selected ? [positions.get(graphRefKey(state.selected))].filter(Boolean) : [...positions.values()];
  const target = graph2DFrame(points);
  const from = { zoom: state.zoom, panX: state.panX, panY: state.panY };
  viewportTransition.start(progress => {
    for (const key of ["zoom", "panX", "panY"]) state[key] = from[key] + (target[key] - from[key]) * progress;
    updateViewport();
  }, animate ? motionDuration() : 0);
}

function setExploration(scope, memoryType) {
  viewportTransition.cancel();
  state.graph3d?.cancelTransition();
  ++state.detailRequestId;
  state.exploration = scope;
  state.memoryType = memoryType;
  state.focused = false;
  state.selected = undefined;
  state.entityDetails = undefined;
  state.inspectorOpen = false;
  state.showList = false;
  getElement("graph-list-toggle").textContent = "Show list";
  getElement("graph-list-toggle").setAttribute("aria-pressed", "false");
  getElement("graph-focus").textContent = "Focus neighborhood";
  updateSelectionControls();
  renderGraph();
  renderList();
  frameGraph(false, false);
  updateGraphStatus();
  getElement(scope === "overview" ? "graph-overview" : "graph-workspace-title").focus();
}

function updateSelectionControls() {
  const hasSelection = Boolean(state.selected);
  if (!hasSelection) announceSelection("");
  const isDrawn = hasSelection && visibleGraph().nodes.some(node => graphRefKey(node) === graphRefKey(state.selected));
  getElement("graph-center-selection").disabled = !isDrawn;
  getElement("graph-details-toggle").disabled = !hasSelection;
  getElement("graph-focus").disabled = !state.entityDetails;
  const showInspector = hasSelection && state.inspectorOpen;
  getElement("graph-inspector").hidden = !showInspector;
  getElement("graph-layout").classList.toggle("has-inspector", showInspector);
  getElement("graph-details-toggle").setAttribute("aria-expanded", String(showInspector));
}

function renderOverview() {
  const overview = getElement("graph-overview");
  overview.replaceChildren();
  const paragraph = text => {
    const result = document.createElement("p");
    result.textContent = text;
    return result;
  };
  if (state.loadStatus !== "ready") {
    overview.append(paragraph(state.loadStatus === "loading"
      ? "Loading project knowledge…"
      : "Knowledge overview unavailable. Use Apply filters or Refresh to retry."));
    return;
  }
  const { saved, proposals, evidenceCount, memoryTypes } = graphKnowledgeOverview(state.nodes);
  const heading = document.createElement("h3");
  heading.textContent = "Saved knowledge";
  overview.append(heading, paragraph(saved.length
    ? `${saved.length} saved memories in the loaded graph. Start with a memory type or read an example, then explore its connections.`
    : "No saved memories in the loaded graph. Proposals and supporting evidence are separate below."));
  const types = document.createElement("div");
  types.className = "graph-knowledge-types";
  memoryTypes.forEach(({ type, count }) => {
    const label = type ? type.replaceAll("_", " ") : "Unspecified type";
    const button = reviewButton(`${label} (${count})`, () => setExploration("memory", type));
    button.className = "btn";
    types.append(button);
  });
  if (saved.length) types.append(reviewButton("Explore saved memories", () => setExploration("memory")));
  overview.append(types);
  const examples = document.createElement("ul");
  examples.className = "graph-knowledge-examples";
  saved.slice(0, 3).forEach(node => {
    const item = document.createElement("li");
    const button = reviewButton(node.content || node.label, () => {
      setExploration("memory");
      selectNode(node, "overview");
    });
    const text = button.textContent;
    button.textContent = text.length > 180 ? `${text.slice(0, 177)}…` : text;
    item.append(button);
    examples.append(item);
  });
  overview.append(examples);
  const row = (title, text, action, scope, count) => {
    const section = document.createElement("div");
    section.className = "graph-overview-row";
    const content = document.createElement("div");
    const heading = document.createElement("h3");
    heading.textContent = title;
    content.append(heading, paragraph(text));
    const button = reviewButton(action, () => setExploration(scope));
    button.className = "btn";
    button.disabled = !count;
    section.append(content, button);
    overview.append(section);
  };
  row("Proposed knowledge", `${proposals.length} memory proposals. Proposals are not the same as saved knowledge; check their status before deciding.`,
    "Explore proposals", "candidate", proposals.length);
  row("Supporting evidence", `${evidenceCount} tags, source sessions, activity events, and diagnostics explain where knowledge came from.`,
    "Explore evidence", "evidence", evidenceCount);
  const all = reviewButton("Explore all loaded items", () => setExploration("all"));
  all.className = "btn";
  all.disabled = !state.nodes.length;
  overview.append(all);
}

function updateWorkspaceView() {
  const overview = state.exploration === "overview";
  getElement("graph-overview").hidden = !overview;
  getElement("graph-overview-back").hidden = overview;
  getElement("graph-exploration-controls").hidden = overview;
  getElement("graph-view-controls").hidden = overview;
  getElement("graph-legend-details").hidden = overview;
  const labels = { overview: "What this project knows", all: "All loaded items", memory: "Saved knowledge", candidate: "Proposed knowledge", evidence: "Supporting evidence" };
  getElement("graph-workspace-title").textContent = state.memoryType !== undefined
    ? `Saved knowledge: ${state.memoryType.replaceAll("_", " ") || "Unspecified type"}`
    : labels[state.exploration];
  updateSelectionControls();
  if (overview) renderOverview();
}

function setWorkspaceExpanded(expanded) {
  if (state.expanded === expanded) return;
  const workspace = getElement("graph-workspace");
  const previous = workspace.getBoundingClientRect();
  state.expansionAnimation?.cancel();
  state.expanded = expanded;
  if (expanded) {
    restoreWorkspaceFocus = document.activeElement;
    workspaceInertSiblings = [];
    for (let ancestor = workspace; ancestor.parentElement; ancestor = ancestor.parentElement) {
      Array.from(ancestor.parentElement.children).forEach(sibling => {
        if (sibling !== ancestor) {
          workspaceInertSiblings.push([sibling, sibling.inert]);
          sibling.inert = true;
        }
      });
      if (ancestor.parentElement === document.body) break;
    }
  } else {
    workspaceInertSiblings.forEach(([element, inert]) => { element.inert = inert; });
    workspaceInertSiblings = [];
  }
  workspace.classList.toggle("is-expanded", expanded);
  document.body.classList.toggle("graph-workspace-open", expanded);
  workspace.setAttribute("role", expanded ? "dialog" : "region");
  if (expanded) workspace.setAttribute("aria-modal", "true");
  else workspace.removeAttribute("aria-modal");
  const toggle = getElement("graph-expand");
  toggle.textContent = expanded ? "Restore workspace" : "Expand workspace";
  toggle.setAttribute("aria-pressed", String(expanded));
  if (expanded) toggle.focus();
  else restoreWorkspaceFocus?.focus();
  const next = workspace.getBoundingClientRect();
  if (motionDuration() && workspace.animate && next.width && next.height) {
    state.expansionAnimation = workspace.animate([
      { transformOrigin: "top left", transform: `translate(${previous.left - next.left}px, ${previous.top - next.top}px) scale(${previous.width / next.width}, ${previous.height / next.height})` },
      { transformOrigin: "top left", transform: "none" },
    ], { duration: 240, easing: "cubic-bezier(0.16, 1, 0.3, 1)" });
    state.expansionAnimation.onfinish = () => { state.expansionAnimation = undefined; };
  }
}

const DOCUMENT_POSITION_PRECEDING = 2;
const DOCUMENT_POSITION_FOLLOWING = 4;

export function graphFocusWrapTarget(focusable, active, shiftKey) {
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) return undefined;
  const outside = !focusable.includes(active);
  // Programmatically focused, untabbable elements (such as the workspace heading) can sit before the first or after the last control.
  if (shiftKey) {
    return active === first || (outside && active?.compareDocumentPosition && active.compareDocumentPosition(first) & DOCUMENT_POSITION_FOLLOWING) ? last : undefined;
  }
  return active === last || (outside && active?.compareDocumentPosition && active.compareDocumentPosition(last) & DOCUMENT_POSITION_PRECEDING) ? first : undefined;
}

function setupGraphWorkspace() {
  getElement("graph-workspace-title").tabIndex = -1;
  getElement("graph-expand").addEventListener("click", () => setWorkspaceExpanded(!state.expanded));
  getElement("graph-overview-back").addEventListener("click", () => setExploration("overview"));
  getElement("graph-center-selection").addEventListener("click", () => frameGraph(true));
  getElement("graph-details-toggle").addEventListener("click", () => {
    state.inspectorOpen = !state.inspectorOpen;
    updateSelectionControls();
    if (state.inspectorOpen) getElement("graph-inspector").focus();
  });
  // The expanded workspace is modal, so keys must work even when a re-render has dropped focus to the page body.
  document.addEventListener("keydown", event => {
    if (!state.expanded || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setWorkspaceExpanded(false);
    } else if (event.key === "Tab") {
      const focusable = Array.from(getElement("graph-workspace").querySelectorAll('button:not(:disabled), input, select, textarea, summary, [tabindex="0"]'))
        .filter(element => !element.matches(":disabled") && element.getClientRects().length && !element.closest("[hidden]"));
      const target = graphFocusWrapTarget(focusable, document.activeElement, event.shiftKey);
      if (target) {
        event.preventDefault();
        target.focus();
      }
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      viewportTransition.cancel();
      state.expansionAnimation?.cancel();
    }
  });
}

function svgElement(name, attributes = {}) {
  const element = document.createElementNS(svgNamespace, name);
  Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, String(value)));
  return element;
}

function renderGraph() {
  updateWorkspaceView();
  const svg = getElement("graph-canvas");
  const graph3dCanvas = getElement("graph-3d-canvas");
  const { nodes, edges } = visibleGraph();
  const visibility = graphRendererVisibility(state.renderMode);
  const use3d = state.renderMode === "3d";
  svg.hidden = visibility.svgHidden;
  svg.style.display = visibility.svgDisplay;
  graph3dCanvas.hidden = visibility.graph3dHidden;
  graph3dCanvas.style.display = visibility.graph3dDisplay;
  if (state.exploration === "overview") {
    state.graph3d?.cancelTransition();
    getElement("graph-viewport").hidden = true;
    return;
  }
  if (use3d && state.graph3d) state.graph3d.update(nodes, edges, state.selected);
  if (!visibility.renderSvg) return;
  const positions = layoutGraphNodes(nodes);
  const scene = svgElement("g");
  const defs = svgElement("defs");
  [["inferred", "#6366f1"], ["manual", "#16a34a"], ["derived", "#f59e0b"]].forEach(([origin, color]) => {
    const marker = svgElement("marker", {
      id: `graph-arrow-${origin}`, viewBox: "0 0 10 10", refX: "9", refY: "5",
      markerWidth: "5", markerHeight: "5", orient: "auto-start-reverse",
    });
    marker.append(svgElement("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: color }));
    defs.append(marker);
  });
  scene.append(defs);

  edges.forEach(edge => {
    const coordinates = graphEdgeCoordinates(edge, positions, state.selected);
    if (!coordinates) return;
    const description = `${edge.type.replaceAll("_", " ")}; ${edge.origin}; confidence ${Math.round(edge.confidence * 100)}%; ${edge.rationale}`;
    const line = svgElement("line", {
      ...coordinates,
      class: graphEdgeClass(edge),
      "marker-end": `url(#graph-arrow-${edge.origin})`,
      "aria-label": description,
    });
    const title = svgElement("title");
    title.textContent = description;
    line.append(title);
    scene.append(line);
    if (edges.length <= 40) {
      const label = svgElement("text", {
        x: (coordinates.x1 + coordinates.x2) / 2,
        y: (coordinates.y1 + coordinates.y2) / 2 - 4,
        class: "graph-edge-label",
      });
      label.textContent = edge.type.replaceAll("_", " ");
      scene.append(label);
    }
  });

  nodes.forEach(node => {
    const position = positions.get(graphRefKey(node));
    const selected = state.selected && graphRefKey(state.selected) === graphRefKey(node);
    const group = svgElement("g", {
      class: `graph-node graph-kind-${node.kind}${selected ? " is-selected" : ""}`,
      transform: `translate(${position.x} ${position.y})`,
      tabindex: "0",
      role: "button",
      "aria-pressed": Boolean(selected),
      "aria-label": `${node.kind.replaceAll("_", " ")}: ${node.label}`,
      "data-kind": node.kind,
      "data-id": node.id,
    });
    const title = svgElement("title");
    title.textContent = `${node.label}${node.content ? ` — ${node.content}` : ""}`;
    group.append(title);
    group.append(svgElement("circle", { r: selected ? 10 : 7 }));
    if (nodes.length <= 35 || selected) {
      const label = svgElement("text", { x: 11, y: 4, class: "graph-node-label" });
      label.textContent = node.label.length > 32 ? `${node.label.slice(0, 29)}…` : node.label;
      group.append(label);
    }
    group.addEventListener("click", () => selectNode(node, "graph"));
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectNode(node, "graph");
      }
    });
    scene.append(group);
  });
  state.scene = scene;
  svg.replaceChildren(scene);
  updateViewport();
}

function updateViewport() {
  if (state.scene) {
    state.scene.setAttribute("transform", `translate(${state.panX} ${state.panY}) scale(${state.zoom})`);
  }
}

function appendProperty(list, label, value) {
  if (value === undefined || value === null || value === "") return;
  const term = document.createElement("dt");
  term.textContent = label;
  const description = document.createElement("dd");
  description.textContent = Array.isArray(value) ? value.join(", ") : String(value);
  list.append(term, description);
}

function reviewButton(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-primary";
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

export function graphCorrectionRequiresRationale(type) {
  return type === "conflicts_with" || type === "supersedes";
}

export function renderRelationshipEditor(container, node, nodes, edge, remove, onSubmit, opener) {
  container.replaceChildren();
  const form = document.createElement("form");
  form.className = "graph-edit-form";
  const fields = document.createElement("fieldset");
  fields.disabled = state.mutating;
  fields.setAttribute("data-graph-edit-control", "");
  const legend = document.createElement("legend");
  legend.textContent = remove ? "Remove relationship" : edge ? "Override relationship" : "Add relationship";
  fields.append(legend);
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = remove
    ? "This hides the link and prevents inference from restoring it. Its evidence is preserved."
    : edge
      ? "This saves a manual decision for the same directed link and type. Original evidence is preserved."
      : "Create an outgoing link from this node. To correct a type, remove the original link, then add its replacement.";
  fields.append(hint);
  const labelControl = (label, control) => {
    const wrapper = document.createElement("label");
    wrapper.textContent = label;
    wrapper.append(control);
    fields.append(wrapper);
  };
  const targetSelect = document.createElement("select");
  targetSelect.required = true;
  if (!edge) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a target node";
    targetSelect.append(placeholder);
    const unique = new Map(nodes.map(target => [graphRefKey(target), target]));
    unique.forEach(target => {
      if (graphRefKey(target) === graphRefKey(node)) return;
      const option = document.createElement("option");
      option.value = graphRefKey(target);
      option.textContent = `${target.kind}: ${target.label} (${target.id})`;
      targetSelect.append(option);
    });
    labelControl("Target node", targetSelect);
  } else {
    const direction = document.createElement("p");
    direction.className = "hint";
    direction.textContent = `${edge.source.kind}: ${edge.source.id} → ${edge.type.replaceAll("_", " ")} → ${edge.target.kind}: ${edge.target.id}`;
    fields.append(direction);
  }
  const typeSelect = document.createElement("select");
  Object.entries(graphRelationshipLabels).forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    typeSelect.append(option);
  });
  typeSelect.value = edge?.type ?? "related_to";
  if (!edge) labelControl("Relationship type", typeSelect);
  const rationale = document.createElement("textarea");
  rationale.maxLength = 500;
  rationale.rows = 3;
  const rationaleLabel = document.createElement("label");
  const rationaleText = document.createElement("span");
  const updateRationale = () => {
    rationale.required = graphCorrectionRequiresRationale(typeSelect.value);
    rationaleText.textContent = rationale.required ? "Rationale (required)" : "Rationale (optional)";
  };
  updateRationale();
  typeSelect.addEventListener("change", updateRationale);
  rationaleLabel.append(rationaleText, rationale);
  fields.append(rationaleLabel);
  const notice = document.createElement("p");
  notice.className = "hint";
  notice.textContent = "Graph edits never approve, reject, or supersede memories. Do not include secrets or raw transcripts.";
  fields.append(notice);
  const status = document.createElement("p");
  status.className = "graph-edit-status";
  status.tabIndex = -1;
  status.setAttribute("role", "status");
  const actions = document.createElement("div");
  actions.className = "card-actions";
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = remove ? "btn btn-danger" : "btn btn-primary";
  submit.textContent = remove ? "Remove link" : "Save manual link";
  const cancel = reviewButton("Cancel", () => {
    container.replaceChildren();
    opener?.focus();
  });
  cancel.className = "btn";
  actions.append(submit, cancel);
  fields.append(actions);
  form.append(fields, status);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (state.mutating || fields.disabled) return;
    if (rationale.required && !rationale.value.trim()) {
      status.textContent = "Enter a rationale for this correction.";
      rationale.focus();
      return;
    }
    const [targetKind, targetId] = edge ? [edge.target.kind, edge.target.id] : JSON.parse(targetSelect.value);
    const input = remove
      ? { relationshipId: edge.id, rationale: rationale.value.trim() }
      : {
          source: edge?.source ?? { kind: node.kind, id: node.id },
          target: { kind: targetKind, id: targetId },
          type: edge?.type ?? typeSelect.value,
          rationale: rationale.value.trim(),
        };
    status.textContent = "Saving relationship…";
    // Disabling the fields would drop focus from the submit button to the page.
    status.focus();
    fields.disabled = true;
    try {
      await onSubmit(input, remove);
      status.textContent = "Relationship saved. Apply filters to reload if the graph did not refresh.";
    } catch (error) {
      status.textContent = `Relationship edit failed: ${errorText(error)} Inspect the graph and audit before retrying if the request timed out.`;
      fields.disabled = false;
      if (document.activeElement === status) submit.focus();
    }
  });
  container.append(form);
}

function keepFocus(update) {
  const inspector = getElement("graph-inspector");
  const active = document.activeElement;
  const wasInInspector = inspector.contains(active);
  const node = active?.dataset?.id ? { kind: active.dataset.kind, id: active.dataset.id } : undefined;
  const view = node && ["graph", "list"].find(name => nodeControl(node, name) === active);
  update();
  if (wasInInspector) {
    if (inspector.hidden) getElement("graph-workspace-title").focus();
    else if (!inspector.contains(document.activeElement)) inspector.focus();
  } else if (view) {
    (nodeControl(node, view) ?? getElement("graph-workspace-title")).focus();
  }
}

function showEntityDetails(detail) {
  const opensNeighborhood = state.pendingNeighborhood;
  state.pendingNeighborhood = false;
  state.entityDetails = detail;
  if (opensNeighborhood) state.focused = true;
  getElement("graph-focus").textContent = state.focused ? "Show category graph" : "Focus neighborhood";
  renderInspector(detail.entity, detail.edges);
  const { content, summary, label } = state.selected;
  announceSelection(`Showing details for ${(content || summary || label).slice(0, 120)}`);
  return opensNeighborhood;
}

function showDetailsError(error) {
  const message = `Could not load node details: ${errorText(error)}`;
  getElement("graph-inspector").textContent = message;
  announceSelection(message);
}

function announceSelection(message) {
  getElement("graph-selection-status").textContent = message;
}

async function mutateRelationship(input, remove) {
  state.mutating = true;
  document.querySelectorAll("[data-graph-edit-control]").forEach(control => { control.disabled = true; });
  try {
    await apiRequest(remove ? "/api/graph/relationships/remove" : "/api/graph/relationships", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
  } finally {
    state.mutating = false;
    document.querySelectorAll("[data-graph-edit-control]").forEach(control => { control.disabled = false; });
  }
  const savedMessage = remove ? "Relationship removed. Evidence preserved; memory lifecycle unchanged." : "Manual relationship saved. Memory lifecycle unchanged.";
  if (state.loadStatus !== "ready") {
    // A pending or failed load owns the workspace state, so restart it to include this edit.
    if (await loadGraph()) setStatus(savedMessage, "success");
    return;
  }
  const selected = state.selected;
  const requestId = ++state.requestId;
  const detailRequestId = ++state.detailRequestId;
  const query = graphQuery(state.filters);
  // Settled separately: a failed graph refresh must not discard details the user is waiting for.
  const [graph, detail] = await Promise.allSettled([
    apiRequest(`/api/graph?${query}`),
    selected ? apiRequest(`/api/graph/entities/${encodeURIComponent(selected.kind)}/${encodeURIComponent(selected.id)}`) : undefined,
  ]);
  if (requestId !== state.requestId) return;
  if (graph.status === "fulfilled") {
    state.nodes = graph.value.nodes;
    state.edges = graph.value.edges;
    state.graphTruncated = graph.value.truncated;
  }
  let openedNeighborhood = false;
  keepFocus(() => {
    if (selected && detailRequestId === state.detailRequestId) {
      if (detail.status === "fulfilled") openedNeighborhood = showEntityDetails(detail.value);
      else if (!state.entityDetails) showDetailsError(detail.reason);
    }
    renderGraph();
    renderList();
  });
  if (openedNeighborhood) frameGraph();
  const failure = [graph, detail].find(result => result.status === "rejected");
  if (failure) setStatus(`Relationship saved, but the graph could not refresh: ${errorText(failure.reason)} Apply filters to reload before making another correction.`, "error");
  else setStatus(savedMessage, "success");
}

function neighborhoodLabel() {
  return state.focused ? "Show category graph" : "Explore this neighborhood";
}

function renderInspector(node, edges = []) {
  const inspector = getElement("graph-inspector");
  inspector.replaceChildren();
  const heading = document.createElement("h2");
  heading.textContent = graphKindLabels[node.kind] ?? "Item details";
  const headingRow = document.createElement("div");
  headingRow.className = "graph-item-heading";
  const close = reviewButton("Close", () => {
    state.inspectorOpen = false;
    updateSelectionControls();
    getElement("graph-details-toggle").focus();
  });
  close.className = "btn";
  headingRow.append(heading, close);
  inspector.append(headingRow);
  const label = document.createElement("h3");
  label.textContent = node.label;
  inspector.append(label);
  const content = [...new Set([node.content, node.summary, node.sourceExcerpt].filter(Boolean))];
  if (!content.length) content.push("No additional text is stored for this item.");
  content.forEach(value => {
    const paragraph = document.createElement("p");
    paragraph.className = "graph-item-content";
    paragraph.textContent = value;
    inspector.append(paragraph);
  });
  if (node.status) {
    const status = document.createElement("p");
    status.className = "hint";
    status.textContent = `Status: ${node.status.replaceAll("_", " ")}`;
    inspector.append(status);
  }
  if (node.kind === "memory" && node.status === "active" && node.content) {
    inspector.append(reviewButton("Review or edit memory", () => {
      setWorkspaceExpanded(false);
      window.dispatchEvent(new CustomEvent("review-graph-memory", { detail: node }));
    }));
  }
  if (node.kind === "candidate" && node.content) {
    const actions = document.createElement("div");
    actions.className = "card-actions";
    actions.append(
      reviewButton("Approve", () => reviewCandidate(node.id, "approve")),
      reviewButton("Reject", () => reviewCandidate(node.id, "reject")),
    );
    inspector.append(actions);
  }
  const technical = document.createElement("details");
  const technicalSummary = document.createElement("summary");
  technicalSummary.textContent = "Technical metadata";
  const properties = document.createElement("dl");
  properties.className = "graph-properties";
  appendProperty(properties, "Kind", node.kind);
  appendProperty(properties, "ID", node.id);
  appendProperty(properties, "Type", node.type);
  appendProperty(properties, "Scope", node.scope);
  appendProperty(properties, "Status", node.status);
  appendProperty(properties, "Sensitivity", node.sensitivity);
  appendProperty(properties, "Confidence", node.confidence);
  appendProperty(properties, "Recommended action", node.recommendedAction);
  appendProperty(properties, "Severity", node.severity);
  appendProperty(properties, "Event type", node.eventType);
  appendProperty(properties, "Source tool", node.sourceTool);
  appendProperty(properties, "Created", node.createdAt ? new Date(node.createdAt).toLocaleString() : undefined);
  appendProperty(properties, "Updated", node.updatedAt ? new Date(node.updatedAt).toLocaleString() : undefined);
  appendProperty(properties, "Tags", node.tags);
  technical.append(technicalSummary, properties);
  const relationshipsHeading = document.createElement("h3");
  relationshipsHeading.textContent = `Connections (${edges.length})`;
  const neighborhood = reviewButton(neighborhoodLabel(), toggleFocus);
  neighborhood.className = "btn";
  neighborhood.setAttribute("data-graph-neighborhood", "");
  inspector.append(relationshipsHeading, neighborhood);
  const editing = document.createElement("details");
  const editingSummary = document.createElement("summary");
  editingSummary.textContent = "Relationship editing";
  editing.append(editingSummary);
  const editor = document.createElement("div");
  const openEditor = (opener, edge, remove = false) => {
    editing.open = true;
    renderRelationshipEditor(editor, node, [...state.nodes, ...(state.entityDetails?.neighbors ?? [])], edge, remove, mutateRelationship, opener);
    editor.querySelector("select, textarea")?.focus();
  };
  const add = reviewButton("Add relationship", () => openEditor(add));
  add.disabled = state.mutating;
  add.setAttribute("data-graph-edit-control", "");
  editing.append(add, editor);
  const list = document.createElement("ul");
  list.className = "graph-relations";
  const knownNodes = new Map([...state.nodes, ...(state.entityDetails?.neighbors ?? [])].map(item => [graphRefKey(item), item]));
  edges.forEach(edge => {
    const item = document.createElement("li");
    const description = graphRelationshipDescription(edge, node);
    const relationship = document.createElement("strong");
    relationship.className = `graph-relation-type graph-edge-origin-${edge.origin}`;
    const outgoing = graphRefKey(edge.source) === graphRefKey(node);
    const neighborRef = outgoing ? edge.target : edge.source;
    const neighbor = knownNodes.get(graphRefKey(neighborRef));
    relationship.textContent = `${graphRelationshipLabels[edge.type] ?? edge.type}${outgoing ? "" : " (incoming)"}`;
    const neighborButton = reviewButton(graphNeighborLabel(neighbor, neighborRef), () => selectNode(neighbor ?? neighborRef, "inspector"));
    neighborButton.className = "graph-neighbor";
    const evidence = document.createElement("details");
    const evidenceSummary = document.createElement("summary");
    evidenceSummary.textContent = "Evidence and link actions";
    evidence.append(evidenceSummary);
    const provenance = document.createElement("span");
    provenance.className = "graph-relation-provenance";
    provenance.textContent = description.provenance;
    item.append(relationship, neighborButton);
    evidence.append(provenance);
    if (description.createdAt) {
      const timestamp = document.createElement("time");
      timestamp.dateTime = description.createdAt;
      timestamp.textContent = new Date(description.createdAt).toLocaleString();
      evidence.append(timestamp);
    }
    if (description.rationale) {
      const rationale = document.createElement("p");
      rationale.textContent = description.rationale;
      evidence.append(rationale);
    }
    const actions = document.createElement("div");
    actions.className = "card-actions";
    const override = reviewButton(edge.origin === "manual" ? "Edit manual link" : "Override link", () => openEditor(override, edge));
    const remove = reviewButton("Remove link", () => openEditor(remove, edge, true));
    override.className = "btn";
    remove.className = "btn btn-danger";
    override.disabled = remove.disabled = state.mutating;
    override.setAttribute("data-graph-edit-control", "");
    remove.setAttribute("data-graph-edit-control", "");
    actions.append(override, remove);
    evidence.append(actions);
    item.append(evidence);
    list.append(item);
  });
  if (!edges.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "No connections returned for this item.";
    inspector.append(empty);
  }
  inspector.append(list, editing, technical);
  updateSelectionControls();
}

function resetInspector() {
  const inspector = getElement("graph-inspector");
  inspector.replaceChildren();
  const heading = document.createElement("h2");
  heading.textContent = "Item details";
  const message = document.createElement("p");
  message.className = "hint";
  message.textContent = "Select an item to read its content and connections.";
  inspector.append(heading, message);
  updateSelectionControls();
}

function updateRendererModeControls() {
  getElement("graph-mode-2d").setAttribute("aria-pressed", String(state.renderMode === "2d"));
  getElement("graph-mode-3d").setAttribute("aria-pressed", String(state.renderMode === "3d"));
  const visibility = graphRendererVisibility(state.renderMode);
  const svg = getElement("graph-canvas");
  svg.hidden = visibility.svgHidden;
  svg.style.display = visibility.svgDisplay;
  const graph3dCanvas = getElement("graph-3d-canvas");
  graph3dCanvas.hidden = visibility.graph3dHidden;
  graph3dCanvas.style.display = visibility.graph3dDisplay;
}

function showGraph3DError(error) {
  viewportTransition.cancel();
  state.rendererRequestId += 1;
  disposeGraphRenderer(state.graph3d);
  state.graph3d = undefined;
  const fallback = graphRendererFallback(error);
  state.renderMode = fallback.renderMode;
  updateRendererModeControls();
  const errorPanel = getElement("graph-3d-error");
  errorPanel.textContent = fallback.message;
  errorPanel.hidden = false;
  renderGraph();
  setStatus(fallback.message, "error");
}

async function show3DGraph() {
  viewportTransition.cancel();
  const nextState = graphStateAfterRendererSwitch(state, "3d");
  if (nextState === state) return;
  Object.assign(state, nextState);
  const requestId = ++state.rendererRequestId;
  getElement("graph-3d-error").hidden = true;
  updateRendererModeControls();
  renderGraph();
  try {
    const renderer = await initializeGraphRenderer(
      () => import("./graph3d.js"),
      () => requestId === state.rendererRequestId && state.renderMode === "3d",
      rendererModule => rendererModule.createGraph3DRenderer(getElement("graph-3d-canvas"), {
        onSelect: node => selectNode(node, "graph3d"),
        onError: showGraph3DError,
      }),
    );
    if (!renderer) return;
    if (requestId !== state.rendererRequestId || state.renderMode !== "3d") {
      disposeGraphRenderer(renderer);
      return;
    }
    state.graph3d = renderer;
    renderGraph();
  } catch (error) {
    if (requestId === state.rendererRequestId && state.renderMode === "3d") showGraph3DError(error);
  }
}

function show2DGraph() {
  state.rendererRequestId += 1;
  disposeGraphRenderer(state.graph3d);
  state.graph3d = undefined;
  Object.assign(state, graphStateAfterRendererSwitch(state, "2d"));
  getElement("graph-3d-error").hidden = true;
  updateRendererModeControls();
  renderGraph();
}

async function reviewCandidate(id, action) {
  try {
    const reason = action === "reject" ? window.prompt("Reason for rejection:") : undefined;
    if (reason === null) return;
    const options = action === "reject"
      ? {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reason ? { reason } : {}),
        }
      : { method: "POST" };
    await apiRequest(`/api/candidates/${encodeURIComponent(id)}/${action}`, options);
    window.dispatchEvent(new CustomEvent("review-graph-candidates-mutated"));
    setStatus(action === "approve" ? "Candidate approved." : "Candidate rejected.", "success");
    state.selected = undefined;
    state.entityDetails = undefined;
    state.focused = false;
    await loadGraph();
  } catch (error) {
    setStatus(`Review action failed: ${errorText(error)}`, "error");
  }
}

function nodeControl(node, view) {
  const selector = view === "graph" ? "#graph-canvas .graph-node" : "#graph-list button[data-graph-node]";
  return Array.from(document.querySelectorAll(selector)).find(control =>
    control.dataset.kind === node.kind && control.dataset.id === node.id,
  );
}

async function selectNode(node, view) {
  viewportTransition.cancel();
  state.graph3d?.cancelTransition();
  const detailRequestId = ++state.detailRequestId;
  state.selected = node;
  state.entityDetails = undefined;
  state.pendingNeighborhood = view === "overview" || view === "inspector";
  state.inspectorOpen = true;
  updateSelectionControls();
  updateGraphListSelection(
    getElement("graph-list").querySelectorAll("button[data-graph-node]"),
    node,
  );
  updateGraphStatus();
  getElement("graph-focus").disabled = true;
  keepFocus(renderGraph);
  const inspector = getElement("graph-inspector");
  // Replacing the content removes the activated control, so move focus first instead of dropping it to the page.
  if (view === "overview" || view === "inspector") inspector.focus();
  inspector.textContent = "Loading node details…";
  announceSelection("");
  try {
    const detail = await apiRequest(`/api/graph/entities/${encodeURIComponent(node.kind)}/${encodeURIComponent(node.id)}`);
    if (detailRequestId !== state.detailRequestId || !state.selected || graphRefKey(state.selected) !== graphRefKey(node)) return;
    keepFocus(() => {
      showEntityDetails(detail);
      if (!state.focused) return;
      renderGraph();
      renderList();
    });
    if (state.focused) frameGraph();
    updateGraphStatus();
  } catch (error) {
    if (detailRequestId !== state.detailRequestId || !state.selected || graphRefKey(state.selected) !== graphRefKey(node)) return;
    showDetailsError(error);
    getElement("graph-focus").disabled = true;
  }
}

export async function loadGraph(filters = state.filters) {
  viewportTransition.cancel();
  const requestId = ++state.requestId;
  ++state.detailRequestId;
  state.selected = undefined;
  state.entityDetails = undefined;
  state.focused = false;
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  state.nodes = [];
  state.edges = [];
  state.graphTruncated = false;
  state.inspectorOpen = false;
  state.loadStatus = "loading";
  getElement("graph-focus").textContent = "Focus neighborhood";
  getElement("graph-focus").disabled = true;
  setStatus("Loading graph…", "loading");
  keepFocus(() => {
    resetInspector();
    renderGraph();
    renderList();
  });
  try {
    state.filters = filters;
    updateFilterFeedback();
    const query = graphQuery(state.filters);
    const graph = await apiRequest(`/api/graph?${query}`);
    if (requestId !== state.requestId) return false;
    state.nodes = graph.nodes;
    state.edges = graph.edges;
    state.graphTruncated = graph.truncated;
    state.loadStatus = "ready";
    renderGraph();
    renderList();
    frameGraph(false, false);
    updateGraphStatus();
    if (state.selected) renderInspector(state.selected, []);
    return true;
  } catch (error) {
    if (requestId !== state.requestId) return false;
    state.nodes = [];
    state.edges = [];
    state.graphTruncated = false;
    state.loadStatus = "error";
    renderGraph();
    renderList();
    setStatus(error.code === "VALIDATION_ERROR"
      ? `Validation error: ${errorText(error)}`
      : `Graph unavailable: ${errorText(error)}`, "error");
    return false;
  }
}

function renderList() {
  const container = getElement("graph-list");
  const { nodes, edges } = visibleGraph();
  container.replaceChildren();
  const overview = state.exploration === "overview";
  getElement("graph-viewport").hidden = overview || state.showList;
  container.hidden = overview || !state.showList;
  if (!nodes.length || overview) return;
  const table = document.createElement("table");
  const header = document.createElement("thead");
  const headerRow = document.createElement("tr");
  ["Kind", "Entity", "Type / scope", "Relationships"].forEach(value => {
    const cell = document.createElement("th");
    cell.textContent = value;
    headerRow.append(cell);
  });
  header.append(headerRow);
  table.append(header);
  const body = document.createElement("tbody");
  const relationshipCounts = new Map();
  edges.forEach(edge => {
    [edge.source, edge.target].forEach(ref => {
      const key = graphRefKey(ref);
      relationshipCounts.set(key, (relationshipCounts.get(key) ?? 0) + 1);
    });
  });
  nodes.forEach(node => {
    const row = document.createElement("tr");
    const kind = document.createElement("td");
    kind.textContent = node.kind.replaceAll("_", " ");
    const entityCell = document.createElement("td");
    const select = document.createElement("button");
    select.type = "button";
    select.textContent = node.label;
    select.dataset.graphNode = "true";
    select.dataset.kind = node.kind;
    select.dataset.id = node.id;
    select.setAttribute("aria-pressed", String(Boolean(state.selected && graphRefKey(state.selected) === graphRefKey(node))));
    select.addEventListener("click", () => selectNode(node, "list"));
    entityCell.append(select);
    const meta = document.createElement("td");
    meta.textContent = [node.type, node.scope, node.status].filter(Boolean).join(" · ");
    const count = document.createElement("td");
    count.textContent = String(relationshipCounts.get(graphRefKey(node)) ?? 0);
    row.append(kind, entityCell, meta, count);
    body.append(row);
  });
  table.append(body);
  container.append(table);
}

function toggleFocus() {
  if (!state.selected || !state.entityDetails) return;
  state.focused = !state.focused;
  getElement("graph-focus").textContent = state.focused ? "Show category graph" : "Focus neighborhood";
  renderGraph();
  renderList();
  // Update only the label: re-rendering the inspector would discard an open relationship form.
  const neighborhood = getElement("graph-inspector").querySelector("[data-graph-neighborhood]");
  if (neighborhood) neighborhood.textContent = neighborhoodLabel();
  frameGraph();
  updateGraphStatus();
}

function setupPanAndZoom() {
  const svg = getElement("graph-canvas");
  let drag;
  svg.addEventListener("pointerdown", event => {
    if (event.target.closest(".graph-node")) return;
    viewportTransition.cancel();
    drag = { x: event.clientX, y: event.clientY, panX: state.panX, panY: state.panY };
    svg.setPointerCapture(event.pointerId);
    svg.classList.add("is-panning");
  });
  svg.addEventListener("pointermove", event => {
    if (!drag) return;
    const bounds = svg.getBoundingClientRect();
    const delta = graphPanDelta(event.clientX - drag.x, event.clientY - drag.y, bounds.width, bounds.height);
    state.panX = drag.panX + delta.x;
    state.panY = drag.panY + delta.y;
    updateViewport();
  });
  const stopDragging = () => {
    drag = undefined;
    svg.classList.remove("is-panning");
  };
  svg.addEventListener("pointerup", stopDragging);
  svg.addEventListener("pointercancel", stopDragging);
  svg.addEventListener("wheel", event => {
    event.preventDefault();
    zoom2D(event.deltaY < 0 ? 1.15 : 1 / 1.15, false);
  }, { passive: false });
  getElement("graph-zoom-in").addEventListener("click", () => {
    if (state.renderMode === "3d" && state.graph3d) {
      state.graph3d.zoomIn();
      return;
    }
    zoom2D(1.2);
  });
  getElement("graph-zoom-out").addEventListener("click", () => {
    if (state.renderMode === "3d" && state.graph3d) {
      state.graph3d.zoomOut();
      return;
    }
    zoom2D(1 / 1.2);
  });
  getElement("graph-reset-view").addEventListener("click", () => {
    if (state.renderMode === "3d" && state.graph3d) {
      state.graph3d.resetView(true);
      return;
    }
    frameGraph();
  });
}

export function graphZoomTarget(viewport, factor) {
  const zoom = Math.max(0.5, Math.min(3, viewport.zoom * factor));
  const ratio = zoom / viewport.zoom;
  return { zoom, panX: 500 - (500 - viewport.panX) * ratio, panY: 350 - (350 - viewport.panY) * ratio };
}

function zoom2D(factor, animate = true) {
  viewportTransition.finish();
  const from = { zoom: state.zoom, panX: state.panX, panY: state.panY };
  const target = graphZoomTarget(from, factor);
  if (!animate) {
    // Wheel events can arrive faster than animation frames; apply each increment immediately so none are lost.
    Object.assign(state, target);
    updateViewport();
    return;
  }
  viewportTransition.start(progress => {
    for (const key of ["zoom", "panX", "panY"]) state[key] = from[key] + (target[key] - from[key]) * progress;
    updateViewport();
  }, motionDuration());
}

if (typeof document !== "undefined") {
  setupGraphFilters();
  setupGraphWorkspace();
  apiRequest("/api/project").then(project => {
    getElement("graph-demo-notice").hidden = project.syntheticPreview !== true;
  }).catch(error => {
    setStatus(`Project context unavailable: ${errorText(error)}`, "error");
  });
  getElement("graph-mode-2d").addEventListener("click", show2DGraph);
  getElement("graph-mode-3d").addEventListener("click", show3DGraph);
  getElement("graph-focus").addEventListener("click", toggleFocus);
  getElement("graph-list-toggle").addEventListener("click", event => {
    state.showList = !state.showList;
    event.currentTarget.textContent = state.showList ? "Hide list" : "Show list";
    event.currentTarget.setAttribute("aria-pressed", String(state.showList));
    viewportTransition.cancel();
    state.graph3d?.cancelTransition();
    renderList();
  });
  setupPanAndZoom();
  window.addEventListener("beforeunload", () => {
    viewportTransition.cancel();
    state.expansionAnimation?.cancel();
    disposeGraphRenderer(state.graph3d);
  });
  window.loadKnowledgeGraph = loadGraph;
  window.setKnowledgeGraphVisible = visible => {
    if (visible) return;
    viewportTransition.cancel();
    state.graph3d?.cancelTransition();
    state.expansionAnimation?.cancel();
    setWorkspaceExpanded(false);
  };
}
