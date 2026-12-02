// World-space bounds are independent of the current pan and zoom.
export interface Bounds { left: number; right: number; top: number; bottom: number }
export const MIN_ZOOM = 0.05;
interface View { x: number; y: number; k: number }

export function fitView(
  bounds: Bounds,
  stage: { width: number; height: number },
  maxZoom = 1.15,
): View | null {
  const w = bounds.right - bounds.left;
  const h = bounds.bottom - bounds.top;
  if (stage.width <= 0 || stage.height <= 0 || w <= 0 || h <= 0) return null;
  const padX = Math.min(28, stage.width / 4);
  const padY = Math.min(28, stage.height / 4);
  const k = Math.min(maxZoom, (stage.width - 2 * padX) / w, (stage.height - 2 * padY) / h);
  return {
    x: stage.width / 2 - (bounds.left + w / 2) * k,
    y: stage.height / 2 - (bounds.top + h / 2) * k,
    k,
  };
}

export function zoomView(view: View, cx: number, cy: number, factor: number, minZoom: number): View {
  const k = Math.max(minZoom, Math.min(3.5, view.k * factor));
  return { x: cx - (cx - view.x) * (k / view.k), y: cy - (cy - view.y) * (k / view.k), k };
}

interface Goal {
  id: string;
  state: string;
  subnodes: readonly { id: string; state: string }[];
}

export function activeTarget(
  goals: readonly Goal[],
  placed: { has(id: string): boolean },
  selected: string | null,
  selectedTask?: string,
): { goal: string; task?: string } | null {
  let first: { goal: string; task?: string } | null = null;
  for (const goal of goals) {
    if (!placed.has(goal.id)) continue;
    const task = goal.subnodes.find((s) => s.state === "active");
    if (!task && goal.state !== "active") continue;
    const target = task ? { goal: goal.id, task: task.id } : { goal: goal.id };
    if (selected === null) return target;
    if (goal.id === selected) {
      if (!selectedTask && goal.state === "active") return { goal: goal.id };
      if (selectedTask && goal.subnodes.some((s) => s.id === selectedTask && s.state === "active")) {
        return { goal: goal.id, task: selectedTask };
      }
      return target;
    }
    first ??= target;
  }
  return first;
}
