import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
// @ts-expect-error three ships no type declarations
import * as THREE from "three";
import { afterEach, expect, it, vi } from "vitest";
import { graphRefKey } from "../../../apps/review-ui/public/graph.js";
import * as layout from "../../../apps/review-ui/public/graph3d-layout.js";
import * as lifecycle from "../../../apps/review-ui/public/graph3d-lifecycle.js";
import * as navigation from "../../../apps/review-ui/public/graph-navigation.js";

afterEach(() => vi.unstubAllGlobals());

type Vector = { clone(): Vector; set(x: number, y: number, z: number): void; toArray(): number[]; length(): number; distanceTo(other: Vector): number };
type Camera = { aspect: number; position: Vector };

async function mountRenderer(width: number, height: number, reducedMotion = true) {
  const source = await readFile(new URL("../../../apps/review-ui/public/graph3d.js", import.meta.url), "utf8");
  const element = () => ({ style: {}, setAttribute: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const container = { clientWidth: width, clientHeight: height, replaceChildren: vi.fn(), append: vi.fn(), getClientRects: () => [{}] };
  let camera!: Camera;
  let resized!: () => void;
  const setSize = vi.fn();
  const context = createContext({
    ...layout, ...lifecycle, ...navigation, graphRefKey,
    THREE: {
      ...THREE,
      PerspectiveCamera: function (...args: number[]) { return camera = new THREE.PerspectiveCamera(...args); },
      WebGLRenderer: class { domElement = element(); setPixelRatio() {} setSize = setSize; render() {} dispose() {} },
    },
    OrbitControls: class { target = new THREE.Vector3(); addEventListener() {} removeEventListener() {} update() {} dispose() {} },
    ResizeObserver: class { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() {} },
    document: { documentElement: {}, visibilityState: "visible", createElement: element, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    window: { devicePixelRatio: 1, matchMedia: () => ({ matches: reducedMotion }) },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  });
  runInContext(source.replace(/^import [\s\S]*?;\r?\n/gm, "").replace(/^export /gm, ""), context);
  const renderer = (context.createGraph3DRenderer as (container: unknown, callbacks: unknown) => {
    update(nodes: unknown[], edges: unknown[]): void; resetView(animate: boolean): void; zoomOut(): void; destroy(): void;
  })(container, { onSelect: vi.fn(), onError: vi.fn() });
  const resize = (nextWidth: number, nextHeight: number) => {
    container.clientWidth = nextWidth;
    container.clientHeight = nextHeight;
    resized();
  };
  return { renderer, camera, resize, setSize };
}

const nodes = Array.from({ length: 12 }, (_, index) => ({ kind: "memory", id: `m${index}`, label: `m${index}` }));

it("keeps the 3D camera when the workspace resizes and refits only on request", async () => {
  const { renderer, camera, resize, setSize } = await mountRenderer(800, 600);
  renderer.update(nodes, []);
  const fitted = camera.position.clone();
  camera.position.set(10, 20, 90);
  resize(300, 900);
  expect(camera.position.toArray()).toEqual([10, 20, 90]);
  expect(camera.aspect).toBeCloseTo(1 / 3);
  expect(setSize).toHaveBeenLastCalledWith(300, 900, false);
  renderer.resetView(false);
  expect(camera.position.length()).toBeGreaterThan(fitted.length());
  renderer.destroy();
});

it("fits once after a container without a size becomes visible", async () => {
  const { renderer, camera, resize } = await mountRenderer(0, 0);
  renderer.update(nodes, []);
  const hidden = camera.position.clone();
  resize(300, 900);
  expect(camera.position.distanceTo(hidden)).toBeGreaterThan(1);
  camera.position.set(10, 20, 90);
  resize(800, 600);
  expect(camera.position.toArray()).toEqual([10, 20, 90]);
  renderer.destroy();
});

it("applies every step of repeated 3D zooms while the previous one is still animating", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const { renderer, camera } = await mountRenderer(800, 600, false);
  renderer.update(nodes, []);
  renderer.resetView(false);
  const start = camera.position.clone();
  // No animation frame runs here, so only the last step is ever pending.
  renderer.zoomOut();
  renderer.zoomOut();
  const oneStep = camera.position.distanceTo(start);
  renderer.zoomOut();
  expect(oneStep).toBeGreaterThan(1);
  expect(camera.position.distanceTo(start) / oneStep).toBeCloseTo((1.22 ** 2 - 1) / 0.22);
  renderer.destroy();
});
