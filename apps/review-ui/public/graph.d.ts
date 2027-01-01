export interface GraphNodeReference {
  kind: string;
  id: string;
  type?: string;
}

export interface GraphPosition {
  x: number;
  y: number;
}

export interface GraphPosition3D extends GraphPosition {
  z: number;
}

export interface GraphEdgePresentation {
  source: GraphNodeReference;
  target: GraphNodeReference;
  type: string;
  origin: "inferred" | "manual" | "derived";
  confidence: number;
  rationale: string;
  createdAt?: string;
}

export function graphRefKey(ref: GraphNodeReference): string;
export function graphStateAfterRendererSwitch<T extends { renderMode: string }>(
  graphState: T,
  renderMode: string,
): Omit<T, "renderMode"> & { renderMode: string };
export function graphRendererVisibility(renderMode: string): {
  renderSvg: boolean;
  svgHidden: boolean;
  svgDisplay: string;
  graph3dHidden: boolean;
  graph3dDisplay: string;
};
export function graphRendererFallback(error: unknown): {
  renderMode: "2d";
  message: string;
};
export function visibleGraphState(graphState: {
  focused: boolean;
  exploration?: string;
  memoryType?: string;
  entityDetails?: {
    entity: GraphNodeReference;
    neighbors: GraphNodeReference[];
    edges: GraphEdgePresentation[];
  };
  nodes: GraphNodeReference[];
  edges: GraphEdgePresentation[];
}): { nodes: GraphNodeReference[]; edges: GraphEdgePresentation[] };
export function graphKnowledgeOverview<T extends GraphNodeReference>(nodes: T[]): {
  saved: T[]; proposals: T[]; evidenceCount: number; memoryTypes: Array<{ type: string; count: number }>;
};
export function graphCorrectionRequiresRationale(type: string): boolean;
export function graphNeighborLabel(
  neighbor: { label?: string; content?: string; summary?: string } | undefined,
  ref: { kind: string; id: string },
): string;
export function graphFocusWrapTarget<T>(focusable: T[], active: unknown, shiftKey: boolean): T | undefined;
export function graphZoomTarget(
  viewport: { zoom: number; panX: number; panY: number },
  factor: number,
): { zoom: number; panX: number; panY: number };
export function renderRelationshipEditor(
  container: HTMLElement,
  node: GraphNodeReference,
  nodes: Array<GraphNodeReference & { label: string }>,
  edge: (GraphEdgePresentation & { id: string }) | undefined,
  remove: boolean,
  onSubmit: (input: unknown, remove: boolean) => Promise<void>,
  opener?: { focus(): void },
): void;
export function buildGraphQuery(search: string, kinds: string[], relationshipTypes: string[]): string;
export function graphFilterSummary(filters: { search: string; kinds: string[]; relationshipTypes: string[] }): string;
export function layoutGraphNodes(nodes: GraphNodeReference[]): Map<string, GraphPosition>;
export function graphEdgeClass(edge: Pick<GraphEdgePresentation, "type" | "origin">): string;
export function graphRelationshipDescription(
  edge: GraphEdgePresentation,
  node: GraphNodeReference,
): { label: string; provenance: string; rationale: string; createdAt: string | undefined };
export function graphEdgeCoordinates(
  edge: { source: GraphNodeReference; target: GraphNodeReference },
  positions: Map<string, GraphPosition>,
  selected?: GraphNodeReference,
): { x1: number; y1: number; x2: number; y2: number } | undefined;
export function graphPanDelta(
  deltaX: number,
  deltaY: number,
  width: number,
  height: number,
): { x: number; y: number };
export function graphStatus(
  nodeCount: number,
  edgeCount: number,
  truncated: boolean,
): { message: string; kind: "" | "empty" };
export function updateGraphListSelection(
  buttons: ArrayLike<{ dataset: { kind?: string; id?: string }; setAttribute(name: string, value: string): void }>,
  selected?: GraphNodeReference,
): void;
