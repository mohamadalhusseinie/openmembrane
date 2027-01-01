import * as THREE from "/vendor/three.module.js";
import { OrbitControls } from "/vendor/OrbitControls.js";
import { graph3dEdgeStyle, graph3dMotionSettings, graphDataUnchanged, layoutGraphNodes3D } from "./graph3d-layout.js";
import {
  clearGraphObjects,
  clearGraphTooltip,
  createGraphPointerSelectionGuard,
  graph3dNavigationIndex,
} from "./graph3d-lifecycle.js";
import { graphRefKey } from "./graph.js";
import { createGraphTransition, graph3DCameraFrame, graphNodeScale } from "./graph-navigation.js";

const NODE_COLORS = {
  memory: "#2563eb",
  candidate: "#9333ea",
  audit_event: "#64748b",
  diagnostic: "#dc2626",
  session: "#0891b2",
  tag: "#ca8a04",
};

function nodeGeometry(kind) {
  if (kind === "candidate") return new THREE.IcosahedronGeometry(8, 0);
  if (kind === "audit_event") return new THREE.BoxGeometry(12, 12, 12);
  if (kind === "diagnostic") return new THREE.TetrahedronGeometry(10);
  if (kind === "session") return new THREE.OctahedronGeometry(10);
  if (kind === "tag") return new THREE.DodecahedronGeometry(9);
  return new THREE.SphereGeometry(8, 12, 8);
}

export function createGraph3DRenderer(container, { onSelect, onError }) {
  const scene = new THREE.Scene();
  const background = getComputedStyle(document.documentElement).getPropertyValue("--bg-secondary").trim();
  scene.background = new THREE.Color(background || "#f5f5f5");
  const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 3000);
  camera.position.set(0, 0, 640);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  container.replaceChildren(renderer.domElement);
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute("role", "group");
  renderer.domElement.setAttribute("aria-label", "3D Knowledge Graph. Use arrow keys to navigate nodes and Enter to select.");

  const controls = new OrbitControls(camera, renderer.domElement);
  const motion = graph3dMotionSettings(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  controls.enableDamping = motion.enableDamping;
  controls.autoRotate = motion.autoRotate;
  controls.rotateSpeed = motion.rotateSpeed;
  controls.enablePan = true;
  controls.enableZoom = true;
  controls.minDistance = 48;
  controls.maxDistance = 1600;
  controls.target.set(0, 0, 0);
  controls.addEventListener("change", handleCameraChange);
  const cameraTransition = createGraphTransition();

  const ambient = new THREE.AmbientLight(0xffffff, 2.2);
  scene.add(ambient);
  const light = new THREE.DirectionalLight(0xffffff, 1.3);
  light.position.set(1, 2, 3);
  scene.add(light);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const tooltip = document.createElement("div");
  tooltip.className = "graph-3d-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.hidden = true;
  container.append(tooltip);

  let nodeMeshes = [];
  let graphObjects = [];
  let resources = [];
  let nodes = [];
  let graphEdges = [];
  let positions = new Map();
  let selectedKey;
  let hoveredKey;
  let destroyed = false;
  let intersecting = true;
  let pendingFit;
  const pointerSelectionGuard = createGraphPointerSelectionGuard();

  function isVisible() {
    return intersecting && document.visibilityState !== "hidden" && container.getClientRects().length > 0;
  }

  function render() {
    if (!destroyed && isVisible()) renderer.render(scene, camera);
  }

  function handleCameraChange() {
    updateNodeMatrices();
    render();
  }

  function cancelTransition() {
    cameraTransition.cancel();
  }

  function transitionCamera(target, position, animate = true) {
    const fromTarget = controls.target.clone();
    const fromPosition = camera.position.clone();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    cameraTransition.start(progress => {
      controls.target.lerpVectors(fromTarget, target, progress);
      camera.position.lerpVectors(fromPosition, position, progress);
      controls.update();
      handleCameraChange();
    }, animate && !reduced ? 240 : 0);
  }

  function clearGraph() {
    clearGraphObjects(scene, graphObjects, nodeMeshes, resources);
    graphObjects = [];
    nodeMeshes = [];
    resources = [];
    nodes = [];
    graphEdges = [];
  }

  function updateNodeMatrices() {
    if (destroyed) return;
    const matrix = new THREE.Matrix4();
    const position = new THREE.Vector3();
    const rotation = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const direction = camera.getWorldDirection(new THREE.Vector3());
    const height = container.clientHeight;
    nodeMeshes.forEach(mesh => {
      mesh.userData.graphNodes.forEach((node, index) => {
        const point = positions.get(graphRefKey(node));
        if (!point) return;
        const key = graphRefKey(node);
        const emphasis = key === selectedKey ? 1.65 : key === hoveredKey ? 1.4 : 1;
        position.set(point.x, point.y, point.z);
        const depth = position.clone().sub(camera.position).dot(direction);
        const size = graphNodeScale(mesh.geometry.boundingSphere.radius, depth, camera.fov, height, emphasis);
        rotation.setFromEuler(new THREE.Euler(index * 0.04, index * 0.07, 0));
        scale.setScalar(size);
        matrix.compose(position, rotation, scale);
        mesh.setMatrixAt(index, matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    });
  }

  function addGraph(nextNodes, nextEdges) {
    clearGraph();
    nodes = nextNodes;
    graphEdges = nextEdges;
    positions = layoutGraphNodes3D(nodes, graphEdges);
    selectedKey = undefined;
    hoveredKey = undefined;
    clearGraphTooltip(tooltip);
    const byKind = new Map();
    nodes.forEach(node => {
      const group = byKind.get(node.kind) ?? [];
      group.push(node);
      byKind.set(node.kind, group);
    });
    byKind.forEach((group, kind) => {
      const geometry = nodeGeometry(kind);
      geometry.computeBoundingSphere();
      const material = new THREE.MeshStandardMaterial({
        color: NODE_COLORS[kind] ?? "#475569",
        roughness: 0.58,
        metalness: 0.05,
      });
      const mesh = new THREE.InstancedMesh(geometry, material, group.length);
      mesh.userData.graphNodes = group;
      mesh.frustumCulled = false;
      scene.add(mesh);
      nodeMeshes.push(mesh);
      graphObjects.push(mesh);
      resources.push(geometry, material);
    });

    const edgeGroups = new Map();
    graphEdges.forEach(edge => {
      const source = positions.get(graphRefKey(edge.source));
      const target = positions.get(graphRefKey(edge.target));
      if (!source || !target) return;
      const style = graph3dEdgeStyle(edge.origin);
      const group = edgeGroups.get(edge.origin) ?? { style, coordinates: [] };
      group.coordinates.push(source.x, source.y, source.z, target.x, target.y, target.z);
      edgeGroups.set(edge.origin, group);
    });
    edgeGroups.forEach(({ style, coordinates }) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(coordinates, 3));
      const material = style.dashSize
        ? new THREE.LineDashedMaterial({ color: style.color, dashSize: style.dashSize, gapSize: style.gapSize, transparent: true, opacity: 0.88 })
        : new THREE.LineBasicMaterial({ color: style.color, transparent: true, opacity: 0.88 });
      const lines = new THREE.LineSegments(geometry, material);
      if (style.dashSize) lines.computeLineDistances();
      scene.add(lines);
      graphObjects.push(lines);
      resources.push(geometry, material);
    });
  }

  function updateHighlight() {
    updateNodeMatrices();
    render();
  }

  function pickNode(event) {
    const bounds = renderer.domElement.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return undefined;
    pointer.set(
      ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
      -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointer, camera);
    const intersections = raycaster.intersectObjects(nodeMeshes, false);
    const hit = intersections[0];
    return hit?.object.userData.graphNodes?.[hit.instanceId];
  }

  function select(node) {
    if (!node) return;
    selectedKey = graphRefKey(node);
    updateHighlight();
    onSelect(node);
  }

  function zoomBy(factor) {
    cameraTransition.finish();
    const offset = camera.position.clone().sub(controls.target);
    const distance = Math.max(controls.minDistance, Math.min(controls.maxDistance, offset.length() * factor));
    if (!offset.lengthSq()) offset.set(0, 0, 1);
    offset.setLength(distance);
    transitionCamera(controls.target.clone(), controls.target.clone().add(offset));
  }

  function syncSize() {
    // Layout size, not the bounding rectangle, which the workspace expansion animation scales.
    const { clientWidth: width, clientHeight: height } = container;
    if (!width || !height) return false;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    return true;
  }

  function fitPoints(points, animate) {
    pendingFit = syncSize() ? undefined : points;
    const frame = graph3DCameraFrame(points, camera.aspect, camera.fov);
    const target = new THREE.Vector3(frame.center.x, frame.center.y, frame.center.z);
    controls.minDistance = frame.minDistance;
    controls.maxDistance = frame.maxDistance;
    camera.far = Math.max(3000, frame.maxDistance * 2);
    camera.updateProjectionMatrix();
    const direction = camera.position.clone().sub(controls.target).normalize();
    if (!direction.lengthSq()) direction.set(0, 0, 1);
    transitionCamera(target, target.clone().addScaledVector(direction, frame.distance), animate);
  }

  function resetView(animate = true) {
    fitPoints([...positions.values()], animate);
  }

  function focusNode(node) {
    const point = positions.get(graphRefKey(node));
    if (point) fitPoints([point], true);
  }

  function handlePointerMove(event) {
    pointerSelectionGuard.pointerMove(event.pointerId, event.clientX, event.clientY);
    const node = pickNode(event);
    const nextKey = node ? graphRefKey(node) : undefined;
    if (nextKey !== hoveredKey) {
      hoveredKey = nextKey;
      tooltip.hidden = !node;
      tooltip.textContent = node ? `${node.kind.replaceAll("_", " ")}: ${node.label}` : "";
      updateHighlight();
    }
    if (node) {
      const bounds = container.getBoundingClientRect();
      tooltip.style.left = `${event.clientX - bounds.left + 12}px`;
      tooltip.style.top = `${event.clientY - bounds.top + 12}px`;
    }
  }

  function handlePointerDown(event) {
    cancelTransition();
    pointerSelectionGuard.pointerDown(event.pointerId, event.clientX, event.clientY);
  }

  function handlePointerUp(event) {
    if (pointerSelectionGuard.pointerUp(event.pointerId, event.clientX, event.clientY) && event.button === 0) {
      select(pickNode(event));
    }
  }

  function handlePointerCancel(event) {
    pointerSelectionGuard.pointerCancel(event.pointerId);
  }

  function handleKeyDown(event) {
    if (!nodes.length) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown" ||
      event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      const currentIndex = nodes.findIndex(node => graphRefKey(node) === selectedKey);
      const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = graph3dNavigationIndex(currentIndex, nodes.length, direction);
      if (nextIndex !== undefined) select(nodes[nextIndex]);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const current = nodes.find(node => graphRefKey(node) === selectedKey) ?? nodes[0];
      select(current);
    }
  }

  function handleContextLost(event) {
    event.preventDefault();
    onError("The WebGL graphics context was lost. The graph has returned to 2D; select 3D to retry.");
  }

  function handlePointerLeave() {
    hoveredKey = undefined;
    tooltip.hidden = true;
    updateHighlight();
  }

  function handleVisibilityChange() {
    if (document.visibilityState === "hidden") cancelTransition();
    render();
  }

  const resizeObserver = new ResizeObserver(() => {
    if (destroyed || !syncSize()) return;
    if (pendingFit) {
      fitPoints(pendingFit, false);
      return;
    }
    updateNodeMatrices();
    render();
  });
  resizeObserver.observe(container);

  const intersectionObserver = typeof IntersectionObserver === "undefined"
    ? undefined
    : new IntersectionObserver(entries => {
        intersecting = Boolean(entries[0]?.isIntersecting);
        if (!intersecting) cancelTransition();
        render();
      });
  intersectionObserver?.observe(container);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  renderer.domElement.addEventListener("pointermove", handlePointerMove);
  renderer.domElement.addEventListener("pointerdown", handlePointerDown);
  renderer.domElement.addEventListener("wheel", cancelTransition, { capture: true, passive: true });
  renderer.domElement.addEventListener("pointerup", handlePointerUp);
  renderer.domElement.addEventListener("pointercancel", handlePointerCancel);
  renderer.domElement.addEventListener("pointerleave", handlePointerLeave);
  renderer.domElement.addEventListener("keydown", handleKeyDown);
  renderer.domElement.addEventListener("webglcontextlost", handleContextLost);
  syncSize();
  render();

  return {
    update(nextNodes, edges, selected) {
      const changed = !graphDataUnchanged(nodes, graphEdges, nextNodes, edges);
      if (changed) {
        cancelTransition();
        addGraph(nextNodes, edges);
      }
      selectedKey = selected ? graphRefKey(selected) : undefined;
      if (changed) resetView(false);
      updateNodeMatrices();
      render();
    },
    zoomIn() {
      zoomBy(0.82);
    },
    zoomOut() {
      zoomBy(1.22);
    },
    resetView,
    focusNode,
    cancelTransition,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelTransition();
      controls.removeEventListener("change", handleCameraChange);
      controls.dispose();
      resizeObserver.disconnect();
      intersectionObserver?.disconnect();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      renderer.domElement.removeEventListener("pointermove", handlePointerMove);
      renderer.domElement.removeEventListener("pointerdown", handlePointerDown);
      renderer.domElement.removeEventListener("wheel", cancelTransition, true);
      renderer.domElement.removeEventListener("pointerup", handlePointerUp);
      renderer.domElement.removeEventListener("pointercancel", handlePointerCancel);
      renderer.domElement.removeEventListener("pointerleave", handlePointerLeave);
      renderer.domElement.removeEventListener("keydown", handleKeyDown);
      renderer.domElement.removeEventListener("webglcontextlost", handleContextLost);
      clearGraph();
      scene.clear();
      renderer.dispose();
      container.replaceChildren();
    },
  };
}
