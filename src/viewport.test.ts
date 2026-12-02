import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { activeTarget, fitView, zoomView } from "./viewport.ts";

describe("viewport navigation", () => {
  it("centers a distant box in the available canvas with padding", () => {
    assert.deepEqual(
      fitView({ left: 1_000_000, right: 1_000_400, top: -20_240, bottom: -20_040 }, { width: 456, height: 256 }),
      { x: -999_972, y: 20_268, k: 1 },
    );
  });

  it("fits the limiting axis on narrow canvases; ignores a hidden canvas", () => {
    const bounds = { left: 0, right: 400, top: 0, bottom: 100 };
    assert.deepEqual(fitView(bounds, { width: 32, height: 20 }), { x: 8, y: 8, k: 0.04 });
    assert.equal(fitView(bounds, { width: 0, height: 800 }), null);
    assert.equal(fitView(bounds, { width: 800, height: 0 }), null);
    assert.equal(fitView(bounds, { width: 4000, height: 4000 })?.k, 1.15);
  });

  it("zooms continuously about the cursor even after fitting below the manual floor", () => {
    const fitted = fitView({ left: 0, right: 44_400, top: 0, bottom: 200 }, { width: 500, height: 200 });
    assert.ok(fitted);
    assert.deepEqual(fitted, { x: 28, y: 99, k: 0.01 });
    const minZoom = fitted.k;
    assert.deepEqual(zoomView(fitted, 78, 89, 0.5, minZoom), fitted);
    const closer = zoomView(fitted, 78, 89, 2, minZoom);
    assert.deepEqual(closer, { x: -22, y: 109, k: 0.02 });
    assert.deepEqual(zoomView(closer, 78, 89, 0.5, minZoom), fitted);
    assert.equal(zoomView({ x: 0, y: 0, k: 1 }, 0, 0, 10, 0.05).k, 3.5);
  });
});

describe("active work", () => {
  const goals = [
    { id: "ready", state: "unstarted", ready: true, subnodes: [] },
    { id: "checking", state: "verifying", subnodes: [] },
    { id: "A", state: "waiting", subnodes: [
      { id: "done", state: "verified" }, { id: "a", state: "active" },
    ] },
    { id: "B", state: "active", subnodes: [
      { id: "b1", state: "active" }, { id: "b2", state: "active" },
    ] },
    { id: "C", state: "active", subnodes: [] },
  ];
  const placed = new Set(goals.map((g) => g.id));

  it("prefers a selected active goal or task, otherwise active work in plan order", () => {
    assert.deepEqual(activeTarget(goals, placed, null), { goal: "A", task: "a" });
    assert.deepEqual(activeTarget(goals, placed, "ready"), { goal: "A", task: "a" });
    assert.deepEqual(activeTarget(goals, placed, "B"), { goal: "B" });
    assert.deepEqual(activeTarget(goals, placed, "B", "b2"), { goal: "B", task: "b2" });
    assert.deepEqual(activeTarget(goals, placed, "C"), { goal: "C" });
  });

  it("skips items without layout and never substitutes ready or verifying work", () => {
    assert.deepEqual(activeTarget(goals, new Set(["B"]), "A", "a"), { goal: "B", task: "b1" });
    assert.equal(activeTarget(goals, new Set(["ready", "checking"]), null), null);
    assert.equal(activeTarget([], placed, null), null);
  });
});
