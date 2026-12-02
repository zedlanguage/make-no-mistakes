// Generic live DAG viewer client: subscribes to SSE /api/events, fetches
// /api/state, requests compound/compact Sugiyama layouts from /api/layout, and
// renders ring/phase bands, nested code-module sub-DAGs inside macro boxes,
// bold macro edges and arrowheads, hover/click transitive dependency cones,
// search/filters, and an interactive Inspector + Live Queue sidebar.

import { activeTarget, type Bounds, fitView, MIN_ZOOM, zoomView } from "./viewport.js";

type NodeState = "unstarted" | "active" | "verifying" | "verified" | "done" | "waiting" | "blocked";
interface SubNode {
  parent: string; id: string; title: string; cleanTitle: string; short: string;
  owner: string; files: string[]; needs: string[]; dependents: string[];
  state: NodeState; ready: boolean;
}
interface SubEdge { from: string; to: string }
interface Node {
  id: string; level: number; title: string; cleanTitle: string; short: string;
  ring: string; owner: string; files: string[]; size: string; hard: boolean;
  needs: string[]; dependents: string[]; state: NodeState; ready: boolean;
  completedAt: string | null; completionOrder: number | null;
  completionMarkdown: string | null; completionHtml: string | null;
  subnodes: SubNode[]; subedges: SubEdge[];
}
interface RingSummary {
  id: string; name: string; total: number; done: number; verified: number;
  verifying: number; active: number; ready: number; blocked: number;
}
interface ProgressCounts {
  total: number; done: number; verified: number; verifying: number; active: number;
  ready: number; waiting: number; deferred: number; blocked: number;
}
interface GraphSummary {
  total: number; done: number; verified: number; verifying: number; active: number;
  ready: number; waiting: number; deferred: number; blocked: number;
  subdagParents: number; subnodeTotal: number; subnodeDone: number;
  ringsProgress?: ProgressCounts; goals?: ProgressCounts; tasks?: ProgressCounts;
  wave: string; ringOrder: string[]; rings: RingSummary[];
}
interface State {
  now: number;
  title: string;
  statusMarkdown: string | null;
  statusHtml: string | null;
  summary: GraphSummary;
  nodes: Node[];
  problems: string[];
  machine: {
    load: string;
    branch: string | null;
    head: string | null;
    origin: string | null;
    ahead: number;
  };
}
interface Point { x: number; y: number }
interface BoxRect { x: number; y: number; w: number; h: number }
interface BandRect { id: string; y: number; h: number; headerH: number }
interface SubLayout {
  headerH: number; padX: number; padTop: number; padBot: number;
  w: number; h: number;
  boxes: Record<string, BoxRect>;
  edges: { from: string; to: string; points: Point[] }[];
}
interface Layout {
  key: string; w: number; h: number;
  boxes: Record<string, BoxRect>;
  edges: { from: string; to: string; points: Point[] }[];
  bands?: BandRect[];
  sublayouts?: Record<string, SubLayout>;
}

const TICK_MS = 60_000;
const CARD_W = 320;
const CARD_H = 112;
const CARD_LIVE_W = 340;
const CARD_LIVE_H = 116;
const COMPOUND_MIN_W = 340;
const COMPOUND_HEADER_H = 92;
const SUB_NODE_W = 136;
const SUB_NODE_H = 50;
const SVG_NS = "http://www.w3.org/2000/svg";

const STATE_LABELS: Record<string, string> = {
  done: "Done",
  verified: "Verified",
  verifying: "Verifying",
  active: "Active",
  ready: "Ready",
  unstarted: "Waiting",
  waiting: "Deferred",
  blocked: "Blocked",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

function effectiveStatus(n: { state: NodeState; ready: boolean }): string {
  return n.state === "unstarted" && n.ready ? "ready" : n.state;
}

function sizeOf(n: Node): { w: number; h: number } {
  if (showSubDags && n.subnodes.length > 0) return { w: COMPOUND_MIN_W, h: CARD_LIVE_H };
  if (n.state === "active" || n.state === "verifying" || n.state === "verified") {
    return { w: CARD_LIVE_W, h: CARD_LIVE_H };
  }
  return { w: CARD_W, h: CARD_H };
}

function smoothPath(pts: Point[]): string {
  if (pts.length < 2) return "";
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i].x + pts[i + 1].x) / 2;
    const my = (pts[i].y + pts[i + 1].y) / 2;
    d += ` Q${pts[i].x},${pts[i].y} ${mx},${my}`;
  }
  const end = pts[pts.length - 1];
  d += ` L${end.x},${end.y}`;
  return d;
}

// Header layout: title/wave/progress/counts/search/tools + ring ribbon & status filters.
const top = el("header");
const rowMain = el("div", "hdr-row hdr-main");
const brand = el("div", "brand");
const titleEl = el("h1", "", "Project Plan DAG");
const waveBadge = el("span", "wave-badge");
const problemBtn = el("button", "problem-pill");
problemBtn.type = "button";
problemBtn.style.display = "none";
problemBtn.addEventListener("click", () => showProblems());
brand.append(titleEl, waveBadge, problemBtn);

const counts = el("div", "counts");
const machine = el("div", "machine");

const search = el("input");
search.type = "search";
search.placeholder = "Find id, module, owner, file…";
search.setAttribute("aria-label", "Find a node or module");

const tools = el("div", "tools");
function button(label: string, help: string, act: () => void): HTMLButtonElement {
  const b = el("button", "", label);
  b.type = "button";
  b.title = help;
  b.addEventListener("click", act);
  tools.append(b);
  return b;
}

rowMain.append(brand, counts, search, tools, machine);

const rowHierarchy = el("div", "hdr-row hdr-hierarchy");
const hierProgress = el("div", "hier-progress");
rowHierarchy.append(hierProgress);

const rowFilters = el("div", "hdr-row hdr-filters");
const filterStatus = el("div", "filter-status");
const legend = el("div", "legend");
const legendButtons = new Map<string, HTMLButtonElement>();
for (const [key, cls, label] of [
  ["done", "done", "● Done"],
  ["verified", "verified", "✓ Verified"],
  ["verifying", "verifying", "◈ Verifying"],
  ["active", "active", "◐ Active"],
  ["ready", "ready", "○ Ready"],
  ["unstarted", "unstarted", "○ Waiting"],
  ["waiting", "waiting", "◌ Deferred"],
  ["blocked", "blocked", "◌ Blocked"],
]) {
  const b = el("button", `chip ${cls}`, label);
  b.type = "button";
  b.title = `Filter by ${label.slice(2)}`;
  b.addEventListener("click", () => toggleStatusFilter(key));
  legendButtons.set(key, b);
  legend.append(b);
}
rowFilters.append(filterStatus, legend);
top.append(rowMain, rowHierarchy, rowFilters);

const stage = el("main");
const world = el("div", "world");
const svg = document.createElementNS(SVG_NS, "svg");
const bandLayer = svgEl("g", { class: "bands" });
const edgeLayer = svgEl("g", { class: "edges" });
const nodeLayer = el("div", "nodes");
world.append(svg, nodeLayer);
stage.append(world);

const side = el("aside");
const detail = el("section", "detail");
const statusBox = el("section", "status-panel");
const queueBox = el("section", "log");
side.append(detail, statusBox, queueBox);
document.body.append(top, stage, side);

let current: State | null = null;
let pageTitle = "Project Plan DAG";
let nodeById = new Map<string, Node>();
let selected: string | null = null;
let selectedSub: { parent: string; id: string } | null = null;
let hovered: string | null = null;
let hoveredSub: { parent: string; id: string } | null = null;
let statusFilter: string | null = null;
let ringFilter: string | null = null;
let showSubDags = true;

let freshBody = "";
let drawnKey = "";
let layoutNote = "";
let positions = new Map<string, BoxRect>();
let extent = { w: 1, h: 1 };
let view = { x: 0, y: 0, k: 1 };
let minZoom = MIN_ZOOM;
let placed = false;
const cards = new Map<string, HTMLElement>();
const filledFrom = new Map<string, string>();
let lastLayout: Layout | null = null;

function applyView(): void {
  world.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
}

function frame(bounds: Bounds, maxZoom?: number): void {
  const next = fitView(bounds, stage.getBoundingClientRect(), maxZoom);
  if (next) {
    view = next;
    // A huge graph can fit below the normal wheel floor. Keep that overview reachable.
    minZoom = Math.min(MIN_ZOOM, next.k);
    applyView();
  }
}

function fit(ids?: string[], maxZoom?: number): void {
  const isAll = !ids || ids.length === 0;
  const list = isAll ? positions.keys() : ids;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const id of list) {
    const b = positions.get(id);
    if (!b) continue;
    x0 = Math.min(x0, b.x - b.w / 2);
    x1 = Math.max(x1, b.x + b.w / 2);
    y0 = Math.min(y0, b.y - b.h / 2);
    y1 = Math.max(y1, b.y + b.h / 2);
  }
  if (x0 === Infinity) return;
  if (isAll && extent.w > 0 && extent.h > 0) {
    // Ring labels and paths can extend beyond the layout's nominal SVG viewport.
    const ink = svg.getBBox();
    x0 = Math.min(x0, 0, ink.x);
    x1 = Math.max(x1, extent.w, ink.x + ink.width);
    y0 = Math.min(y0, 0, ink.y);
    y1 = Math.max(y1, extent.h, ink.y + ink.height);
  } else if (ids && lastLayout?.bands && current) {
    const rings = new Set(ids.map((id) => nodeById.get(id)?.ring).filter(Boolean));
    for (const band of lastLayout.bands) {
      if (rings.has(band.id)) {
        y0 = Math.min(y0, band.y);
        y1 = Math.max(y1, band.y + band.h);
      }
    }
  }
  frame({ left: x0, right: x1, top: y0, bottom: y1 }, maxZoom);
}

function zoomAt(cx: number, cy: number, factor: number): void {
  view = zoomView(view, cx, cy, factor, minZoom);
  applyView();
}

stage.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  const r = stage.getBoundingClientRect();
  zoomAt(ev.clientX - r.left, ev.clientY - r.top, Math.exp(-ev.deltaY * 0.0015));
}, { passive: false });

let drag: { x: number; y: number } | null = null;
stage.addEventListener("pointerdown", (ev) => {
  drag = { x: ev.clientX, y: ev.clientY };
  stage.setPointerCapture(ev.pointerId);
});
stage.addEventListener("pointermove", (ev) => {
  if (!drag) return;
  view.x += ev.clientX - drag.x;
  view.y += ev.clientY - drag.y;
  drag = { x: ev.clientX, y: ev.clientY };
  applyView();
});
stage.addEventListener("pointerup", (ev) => {
  const d = drag;
  drag = null;
  const near = d !== null && Math.abs(ev.clientX - d.x) < 3 && Math.abs(ev.clientY - d.y) < 3;
  stage.releasePointerCapture(ev.pointerId);
  if (!near) return;
  const hits = document.elementsFromPoint(ev.clientX, ev.clientY);
  const subHit = hits.find(
    (e) => e instanceof HTMLElement && e.dataset.subid && e.dataset.parent,
  ) as HTMLElement | undefined;
  if (subHit) {
    selectSub(subHit.dataset.parent!, subHit.dataset.subid!);
    return;
  }
  const hit = hits.find((e) => e instanceof HTMLElement && e.dataset.id) as HTMLElement | undefined;
  select(hit?.dataset.id ?? null);
});

function centerOf(): Point {
  const r = stage.getBoundingClientRect();
  return { x: r.width / 2, y: r.height / 2 };
}

button("+", "Zoom in", () => { const c = centerOf(); zoomAt(c.x, c.y, 1.3); });
button("−", "Zoom out", () => { const c = centerOf(); zoomAt(c.x, c.y, 1 / 1.3); });
const fitAllBtn = button("Fit all", "Fit the entire DAG to the canvas without clearing filters", () => fit());
const focusActiveBtn = button("Focus active", "Center active work in the selected goal, or the first active item in plan order", focusActive);
fitAllBtn.disabled = focusActiveBtn.disabled = true;
button("Focus live", "Focus active, verifying, verified, and ready items with neighbors", () => fit(focusIds(), 0.95));
const subDagBtn = button("Sub-DAGs: On", "Toggle nested module sub-DAGs inside macro boxes", () => toggleSubDags());
subDagBtn.classList.add("toggle-on");
button("Reset", "Clear filters and search", () => resetFilters());

function focusActive(): void {
  const target = current && activeTarget(current.nodes, positions, selected, selectedSub?.id);
  if (!target) return;
  const card = cards.get(target.goal);
  const box = positions.get(target.goal);
  if (!card || !box) return;

  // Anchor to the final world box, not the card's animated screen position during a relayout.
  let left = box.x - box.w / 2, top = box.y - box.h / 2;
  let width = box.w, height = box.h;
  const task = target.task && card.querySelector<HTMLElement>(`.subnode[data-subid="${CSS.escape(target.task)}"]`);
  if (task) {
    // Walk only the task's local offsets, including the borders of its containing blocks.
    // In compact mode no task box exists, so the visible goal represents its active work.
    for (let child: HTMLElement = task; child !== card;) {
      const parent = child.offsetParent;
      if (!(parent instanceof HTMLElement)) return;
      left += child.offsetLeft + parent.clientLeft;
      top += child.offsetTop + parent.clientTop;
      child = parent;
    }
    width = task.offsetWidth;
    height = task.offsetHeight;
  }
  frame({ left, top, right: left + width, bottom: top + height });
}

function toggleSubDags(): void {
  showSubDags = !showSubDags;
  subDagBtn.textContent = showSubDags ? "Sub-DAGs: On" : "Sub-DAGs: Compact";
  subDagBtn.classList.toggle("toggle-on", showSubDags);
  if (!showSubDags) {
    selectedSub = null;
    hoveredSub = null;
  }
  freshBody = "";
  if (current) {
    void relayout(current).then(() => {
      if (current) render(current);
      fit(focusIds(), 0.95);
    });
  }
}

function resetFilters(): void {
  statusFilter = null;
  ringFilter = null;
  search.value = "";
  updateFilterChips();
  applyHighlightAndFilters();
  fit();
}

function toggleStatusFilter(key: string): void {
  statusFilter = statusFilter === key ? null : key;
  updateFilterChips();
  applyHighlightAndFilters();
  if (statusFilter) {
    const ids = matchingIds();
    if (ids.length > 0) fit(ids);
  }
}

function toggleRingFilter(ring: string): void {
  ringFilter = ringFilter === ring ? null : ring;
  updateFilterChips();
  applyHighlightAndFilters();
  if (ringFilter) {
    const ids = matchingIds();
    if (ids.length > 0) fit(ids);
  }
}

function updateFilterChips(): void {
  for (const [k, btn] of legendButtons) btn.classList.toggle("active-filter", statusFilter === k);
  for (const cell of hierProgress.querySelectorAll<HTMLElement>(".hier-cell.ring")) {
    cell.classList.toggle("active-filter", ringFilter === cell.dataset.ring);
  }
  for (const cell of hierProgress.querySelectorAll<HTMLElement>(".hier-cell.goal")) {
    cell.classList.toggle("selected", selected === cell.dataset.id);
  }
  filterStatus.replaceChildren();
  if (ringFilter) {
    const rInfo = current?.summary.rings.find((r) => r.id === ringFilter);
    const pill = el(
      "button",
      "active-ring-pill",
      `Ring: ${ringFilter}${rInfo && rInfo.name !== rInfo.id ? ` · ${rInfo.name}` : ""} ×`,
    );
    pill.type = "button";
    pill.title = "Clear ring filter";
    pill.addEventListener("click", () => toggleRingFilter(ringFilter!));
    filterStatus.append(pill);
  }
}

function subMatchesQuery(sn: SubNode, query: string): boolean {
  if (query === "") return false;
  const hay = `${sn.id} ${sn.cleanTitle} ${sn.owner} ${sn.files.join(" ")}`.toLowerCase();
  return hay.includes(query);
}

function matchesFilter(n: Node, query: string): boolean {
  if (ringFilter && n.ring !== ringFilter) return false;
  if (statusFilter && effectiveStatus(n) !== statusFilter) return false;
  if (query !== "") {
    const hay = `${n.id} ${n.cleanTitle} ${n.owner} ${n.files.join(" ")} ${n.ring}`.toLowerCase();
    const subHit = n.subnodes.some((sn) => subMatchesQuery(sn, query));
    if (!hay.includes(query) && !subHit) return false;
  }
  return true;
}

function matchingIds(): string[] {
  if (!current) return [];
  const q = search.value.trim().toLowerCase();
  if (!ringFilter && !statusFilter && q === "") return current.nodes.map((n) => n.id);
  return current.nodes.filter((n) => matchesFilter(n, q)).map((n) => n.id);
}

search.addEventListener("input", () => applyHighlightAndFilters());
search.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    search.value = "";
    applyHighlightAndFilters();
    return;
  }
  if (ev.key !== "Enter") return;
  const ids = matchingIds();
  if (ids.length > 0) fit(ids);
});

function focusIds(): string[] {
  if (!current) return [];
  const ids = new Set<string>();
  for (const n of current.nodes) {
    if (n.state === "active" || n.state === "verifying" || n.state === "verified" || n.ready) {
      ids.add(n.id);
      for (const p of n.needs) ids.add(p);
      for (const d of n.dependents) ids.add(d);
    }
  }
  return ids.size > 0 ? [...ids] : current.nodes.map((n) => n.id);
}

function edgesOf(s: State): [string, string][] {
  const out: [string, string][] = [];
  for (const n of s.nodes) for (const need of n.needs) out.push([need, n.id]);
  return out;
}

function ancestorsOf(id: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(nodeById.get(id)?.needs ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const n = nodeById.get(cur);
    if (n) for (const p of n.needs) if (!seen.has(p)) stack.push(p);
  }
  return seen;
}

function descendantsOf(id: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(nodeById.get(id)?.dependents ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const n = nodeById.get(cur);
    if (n) for (const d of n.dependents) if (!seen.has(d)) stack.push(d);
  }
  return seen;
}

function subAncestorsOf(parent: Node, subId: string): Set<string> {
  const byId = new Map(parent.subnodes.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const stack = [...(byId.get(subId)?.needs ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const s = byId.get(cur);
    if (s) for (const p of s.needs) if (!seen.has(p)) stack.push(p);
  }
  return seen;
}

function subDescendantsOf(parent: Node, subId: string): Set<string> {
  const byId = new Map(parent.subnodes.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const stack = [...(byId.get(subId)?.dependents ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const s = byId.get(cur);
    if (s) for (const d of s.dependents) if (!seen.has(d)) stack.push(d);
  }
  return seen;
}

function makeMarker(id: string, cls: string, w = 20, h = 16): SVGMarkerElement {
  const m = svgEl("marker", {
    id,
    viewBox: "0 0 10 8",
    refX: "8.8",
    refY: "4",
    markerWidth: String(w),
    markerHeight: String(h),
    orient: "auto",
    markerUnits: "userSpaceOnUse",
  });
  m.append(svgEl("path", { d: "M 0 0.5 L 9.5 4 L 0 7.5 z", class: cls }));
  return m;
}

async function relayout(s: State): Promise<void> {
  const mode = showSubDags ? "compound" : "compact";
  const graph: Record<string, unknown> = {
    nodes: s.nodes.map((n) => {
      const sz = sizeOf(n);
      const base: Record<string, unknown> = { id: n.id, w: sz.w, h: sz.h };
      if (n.ring) base.group = n.ring;
      if (showSubDags && n.subnodes.length > 0) {
        base.headerH = COMPOUND_HEADER_H;
        base.subdag = {
          nodes: n.subnodes.map((sn) => ({ id: sn.id, w: SUB_NODE_W, h: SUB_NODE_H })),
          edges: n.subedges.map((e): [string, string] => [e.from, e.to]),
        };
      }
      return base;
    }),
    edges: edgesOf(s),
  };
  if (s.summary.ringOrder.length > 0) graph.groupOrder = s.summary.ringOrder;

  const body = JSON.stringify({ mode, graph });
  if (body === freshBody) return;
  const res = await fetch("/api/layout", { method: "POST", body });
  if (!res.ok) throw new Error(String(res.status));
  const answer = await res.json() as { layout: Layout | null; fresh: boolean; error?: string };
  if (answer.fresh) freshBody = body;
  layoutNote = answer.fresh ? "" : answer.error ?? "laying out";
  if (answer.layout && answer.layout.key !== drawnKey) {
    lastLayout = answer.layout;
    draw(answer.layout, s);
  }
}

function drawBands(l: Layout, s: State): void {
  bandLayer.replaceChildren();
  const rings = s.summary.rings;
  if (rings.length === 0) return;
  const ringById = new Map(rings.map((r) => [r.id, r]));

  let bandList: BandRect[] = l.bands ?? [];
  if (bandList.length === 0) {
    const bounds = new Map<string, { y0: number; y1: number }>();
    for (const n of s.nodes) {
      if (!n.ring) continue;
      const b = l.boxes[n.id];
      if (!b) continue;
      const cur = bounds.get(n.ring);
      const topY = b.y - b.h / 2;
      const botY = b.y + b.h / 2;
      if (!cur) bounds.set(n.ring, { y0: topY, y1: botY });
      else {
        cur.y0 = Math.min(cur.y0, topY);
        cur.y1 = Math.max(cur.y1, botY);
      }
    }
    bandList = rings.flatMap((r) => {
      const b = bounds.get(r.id);
      if (!b) return [];
      const y = Math.max(4, b.y0 - 82);
      return [{ id: r.id, y, h: b.y1 - y + 22, headerH: 64 }];
    });
  }

  const padX = 12;
  const bandW = Math.max(420, l.w - padX * 2);
  let idx = 0;
  for (const band of bandList) {
    const r = ringById.get(band.id);
    if (!r) continue;
    const parity = idx % 2 === 0 ? "even" : "odd";
    const statusCls =
      r.done === r.total
        ? " all-done"
        : r.active > 0 || r.verifying > 0 || r.verified > 0
          ? " has-live"
          : "";

    const rect = svgEl("rect", {
      x: String(padX),
      y: String(band.y),
      width: String(bandW),
      height: String(band.h),
      rx: "16",
      class: `ring-band ${parity}${statusCls}`,
    });

    const hdrH = band.headerH;
    const hdrBg = svgEl("rect", {
      x: String(padX + 1),
      y: String(band.y + 1),
      width: String(bandW - 2),
      height: String(hdrH),
      rx: "15",
      class: `ring-band-hdr ${parity}${statusCls}`,
    });

    const sep = svgEl("line", {
      x1: String(padX + 1),
      y1: String(band.y + hdrH),
      x2: String(padX + bandW - 1),
      y2: String(band.y + hdrH),
      class: `ring-band-sep${statusCls}`,
    });

    const badgeW = Math.max(78, r.id.length * 22 + 28);
    const badgeH = 44;
    const badgeX = padX + 18;
    const badgeY = band.y + Math.round((hdrH - badgeH) / 2);
    const badgeBg = svgEl("rect", {
      x: String(badgeX),
      y: String(badgeY),
      width: String(badgeW),
      height: String(badgeH),
      rx: "10",
      class: `ring-badge-bg${statusCls}`,
    });
    const badgeTxt = svgEl("text", {
      x: String(badgeX + badgeW / 2),
      y: String(band.y + Math.round(hdrH / 2) + 11),
      "text-anchor": "middle",
      class: `ring-badge-text${statusCls ? " on-accent" : ""}`,
    });
    badgeTxt.textContent = r.id;

    const compactHdr = bandW < 1150;
    const titleX = badgeX + badgeW + 20;
    const titleTxt = svgEl("text", {
      x: String(titleX),
      y: String(compactHdr ? band.y + 31 : band.y + Math.round(hdrH / 2) + 11),
      class: compactHdr ? "ring-band-title compact" : "ring-band-title",
    });
    titleTxt.textContent = r.name;

    const countsTxt: string[] = [`${r.done}/${r.total} done`];
    if (r.verified > 0) countsTxt.push(`${r.verified} verified`);
    if (r.verifying > 0) countsTxt.push(`${r.verifying} verifying`);
    if (r.active > 0) countsTxt.push(`${r.active} active`);
    if (r.ready > 0) countsTxt.push(`${r.ready} ready`);
    if (r.blocked > 0) countsTxt.push(`${r.blocked} blocked`);
    const metaTxt = svgEl("text", {
      x: String(compactHdr ? titleX : padX + bandW - 24),
      y: String(compactHdr ? band.y + 57 : band.y + Math.round(hdrH / 2) + 9),
      "text-anchor": compactHdr ? "start" : "end",
      class: `ring-band-meta${compactHdr ? " compact" : ""}${statusCls}`,
    });
    metaTxt.textContent = countsTxt.join(compactHdr ? " · " : "  ·  ");

    bandLayer.append(rect, hdrBg, sep, badgeBg, badgeTxt, titleTxt, metaTxt);
    idx++;
  }
}

function draw(l: Layout, s: State): void {
  drawnKey = l.key;
  extent = { w: l.w, h: l.h };
  positions = new Map(Object.entries(l.boxes));
  svg.setAttribute("width", String(extent.w));
  svg.setAttribute("height", String(extent.h));
  nodeLayer.style.width = `${extent.w}px`;
  nodeLayer.style.height = `${extent.h}px`;

  svg.replaceChildren();
  const defs = svgEl("defs");
  defs.append(
    makeMarker("arrow-default", "arrow-fill default", 20, 16),
    makeMarker("arrow-met", "arrow-fill met", 20, 16),
    makeMarker("arrow-up", "arrow-fill up", 24, 18),
    makeMarker("arrow-down", "arrow-fill down", 24, 18),
  );
  svg.append(defs, bandLayer, edgeLayer);
  drawBands(l, s);

  edgeLayer.replaceChildren();
  const stateOf = new Map(s.nodes.map((n) => [n.id, n.state]));
  for (const e of l.edges) {
    if (e.points.length < 2) continue;
    const path = svgEl("path", { d: smoothPath(e.points) });
    path.dataset.from = e.from;
    path.dataset.to = e.to;
    const met = stateOf.get(e.from) === "done";
    path.setAttribute("class", met ? "edge met" : "edge");
    path.setAttribute("marker-end", met ? "url(#arrow-met)" : "url(#arrow-default)");
    edgeLayer.append(path);
  }
  applyHighlightAndFilters();
}

function applySubHighlight(): void {
  const focusSub = hoveredSub ?? selectedSub;
  const q = search.value.trim().toLowerCase();

  for (const [parentId, card] of cards) {
    const parent = nodeById.get(parentId);
    if (!parent || parent.subnodes.length === 0) continue;
    const subElems = card.querySelectorAll<HTMLElement>(".subnode");
    const subEdgeElems = card.querySelectorAll<SVGPathElement>(".sub-edge");
    if (subElems.length === 0) continue;

    const activeInThis = focusSub !== null && focusSub.parent === parentId ? focusSub.id : null;
    const upSubs = activeInThis ? subAncestorsOf(parent, activeInThis) : null;
    const downSubs = activeInThis ? subDescendantsOf(parent, activeInThis) : null;
    const subById = new Map(parent.subnodes.map((s) => [s.id, s]));

    for (const elSub of subElems) {
      const sid = elSub.dataset.subid ?? "";
      const sn = subById.get(sid);
      const isSelected = selectedSub !== null && selectedSub.parent === parentId && selectedSub.id === sid;
      const isFocus = activeInThis === sid;
      const isUp = upSubs !== null && upSubs.has(sid);
      const isDown = downSubs !== null && downSubs.has(sid);
      const isFound = q !== "" && sn !== undefined && subMatchesQuery(sn, q);
      const dim = activeInThis !== null && !isFocus && !isUp && !isDown;
      elSub.classList.toggle("sub-selected", isSelected);
      elSub.classList.toggle("sub-focus", isFocus);
      elSub.classList.toggle("sub-rel-up", isUp);
      elSub.classList.toggle("sub-rel-down", isDown);
      elSub.classList.toggle("sub-found", isFound);
      elSub.classList.toggle("sub-dim", dim);
    }

    const prefix = `sa-${parentId}`;
    for (const p of subEdgeElems) {
      const from = p.dataset.from ?? "";
      const to = p.dataset.to ?? "";
      const met = subById.get(from)?.state === "done";
      let isUpEdge = false;
      let isDownEdge = false;
      if (activeInThis !== null && upSubs && downSubs) {
        if ((to === activeInThis || upSubs.has(to)) && upSubs.has(from)) isUpEdge = true;
        else if ((from === activeInThis || downSubs.has(from)) && downSubs.has(to)) isDownEdge = true;
      }
      const dim = activeInThis !== null && !isUpEdge && !isDownEdge;
      p.classList.toggle("met", met);
      p.classList.toggle("sub-lit-up", isUpEdge);
      p.classList.toggle("sub-lit-down", isDownEdge);
      p.classList.toggle("sub-dim", dim);
      if (isUpEdge) p.setAttribute("marker-end", `url(#${prefix}-up)`);
      else if (isDownEdge) p.setAttribute("marker-end", `url(#${prefix}-down)`);
      else p.setAttribute("marker-end", met ? `url(#${prefix}-met)` : `url(#${prefix}-default)`);
    }
  }
}

function applyHighlightAndFilters(): void {
  const focus = hoveredSub?.parent ?? hovered ?? selectedSub?.parent ?? selected;
  const upNodes = focus ? ancestorsOf(focus) : null;
  const downNodes = focus ? descendantsOf(focus) : null;
  const q = search.value.trim().toLowerCase();
  const hasFilter = ringFilter !== null || statusFilter !== null || q !== "";

  for (const [id, card] of cards) {
    const n = nodeById.get(id);
    if (!n) continue;
    const matched = !hasFilter || matchesFilter(n, q);
    const found = q !== "" && matched;
    const isFocus = focus === id;
    const isUp = upNodes !== null && upNodes.has(id);
    const isDown = downNodes !== null && downNodes.has(id);
    const dimByFocus = focus !== null && !isFocus && !isUp && !isDown;
    const dimByFilter = hasFilter && !matched;
    card.classList.toggle("found", found);
    card.classList.toggle("rel-up", isUp);
    card.classList.toggle("rel-down", isDown);
    card.classList.toggle("dim", dimByFocus || dimByFilter);
  }

  for (const p of edgeLayer.querySelectorAll<SVGPathElement>("path")) {
    const from = p.dataset.from ?? "";
    const to = p.dataset.to ?? "";
    const fromNode = nodeById.get(from);
    const toNode = nodeById.get(to);
    const met = fromNode?.state === "done";

    let isUpEdge = false;
    let isDownEdge = false;
    let isDirect = false;
    if (focus !== null && upNodes && downNodes) {
      if ((to === focus || upNodes.has(to)) && upNodes.has(from)) {
        isUpEdge = true;
        isDirect = to === focus;
      } else if ((from === focus || downNodes.has(from)) && downNodes.has(to)) {
        isDownEdge = true;
        isDirect = from === focus;
      }
    }

    const filterDim =
      hasFilter && fromNode && toNode && !matchesFilter(fromNode, q) && !matchesFilter(toNode, q);
    const focusDim = focus !== null && !isUpEdge && !isDownEdge;

    p.classList.toggle("met", met);
    p.classList.toggle("lit-up", isUpEdge);
    p.classList.toggle("lit-down", isDownEdge);
    p.classList.toggle("lit-direct", isDirect);
    p.classList.toggle("dim", focusDim || Boolean(filterDim));
    if (isUpEdge) p.setAttribute("marker-end", "url(#arrow-up)");
    else if (isDownEdge) p.setAttribute("marker-end", "url(#arrow-down)");
    else p.setAttribute("marker-end", met ? "url(#arrow-met)" : "url(#arrow-default)");
  }

  applySubHighlight();
}

function stat(parent: HTMLElement, label: string, value: string, cls = ""): HTMLElement {
  const box = el("div", `stat ${cls}`);
  box.append(el("b", "", value), el("span", "", label));
  parent.append(box);
  return box;
}

function fillHeaderRow(n: Node): HTMLElement {
  const head = el("div", "head");
  head.append(el("span", "code", n.id));
  if (n.size) head.append(el("span", "size", n.size));
  if (n.hard) {
    const hard = el("span", "hard", "hard");
    hard.title = "Hard: requires careful design and verification";
    head.append(hard);
  }
  if (n.subnodes.length > 0) {
    const doneSubs = n.subnodes.filter((s) => s.state === "done").length;
    const pill = el("span", "sub-count", `${doneSubs}/${n.subnodes.length} mods`);
    pill.title = `${doneSubs} of ${n.subnodes.length} internal modules done`;
    head.append(pill);
  }
  if (n.state === "verified") {
    const badge = el("span", "owner-pill verified", "verified");
    badge.title = "Passed verification and queued for batched wave commit";
    head.append(badge);
  } else if (n.owner && n.state !== "done") {
    head.append(el("span", `owner-pill ${n.state}`, `@${n.owner}`));
  } else if (n.state === "active" || n.state === "verifying") {
    head.append(el("span", `owner-pill ${n.state}`, STATE_LABELS[n.state]));
  } else if (n.ready) {
    head.append(el("span", "owner-pill ready", "ready"));
  }
  return head;
}

function fill(card: HTMLElement, n: Node, sublayout?: SubLayout): void {
  const head = fillHeaderRow(n);
  const body = el("div", "card-desc", n.cleanTitle || n.short);

  if (showSubDags && sublayout && n.subnodes.length > 0) {
    const hdr = el("div", "node-header");
    hdr.style.height = `${sublayout.headerH}px`;
    hdr.append(head, body);

    const vp = el("div", "sub-viewport");
    vp.style.width = `${sublayout.w}px`;
    vp.style.height = `${sublayout.h}px`;
    vp.style.margin = `${sublayout.padTop}px ${sublayout.padX}px ${sublayout.padBot}px`;

    const subSvg = svgEl("svg", {
      class: "sub-svg",
      width: String(sublayout.w),
      height: String(sublayout.h),
    });
    const prefix = `sa-${n.id}`;
    const defs = svgEl("defs");
    defs.append(
      makeMarker(`${prefix}-default`, "arrow-fill default", 10, 8),
      makeMarker(`${prefix}-met`, "arrow-fill met", 10, 8),
      makeMarker(`${prefix}-up`, "arrow-fill up", 11, 9),
      makeMarker(`${prefix}-down`, "arrow-fill down", 11, 9),
    );
    subSvg.append(defs);

    const subState = new Map(n.subnodes.map((s) => [s.id, s.state]));
    for (const e of sublayout.edges) {
      if (e.points.length < 2) continue;
      const met = subState.get(e.from) === "done";
      const path = svgEl("path", {
        d: smoothPath(e.points),
        class: met ? "sub-edge met" : "sub-edge",
        "marker-end": met ? `url(#${prefix}-met)` : `url(#${prefix}-default)`,
      });
      path.dataset.from = e.from;
      path.dataset.to = e.to;
      subSvg.append(path);
    }

    const subNodesEl = el("div", "sub-nodes");
    for (const sn of n.subnodes) {
      const sb = sublayout.boxes[sn.id];
      if (!sb) continue;
      const snEl = el("div", `subnode ${sn.state}${sn.ready ? " ready" : ""}`);
      snEl.dataset.parent = n.id;
      snEl.dataset.subid = sn.id;
      snEl.style.left = `${sb.x - sb.w / 2}px`;
      snEl.style.top = `${sb.y - sb.h / 2}px`;
      snEl.style.width = `${sb.w}px`;
      snEl.style.height = `${sb.h}px`;
      const stLabel = STATE_LABELS[effectiveStatus(sn)] ?? sn.state;
      snEl.title = `${n.id} / ${sn.id} [${stLabel}]${sn.owner ? ` (@${sn.owner})` : ""}\n${sn.cleanTitle}${sn.files.length ? `\nFiles: ${sn.files.join(", ")}` : ""}`;

      const sHead = el("div", "sub-head");
      sHead.append(el("span", "sub-dot"), el("span", "sub-code", sn.id));
      const sDesc = el("div", "sub-desc", sn.cleanTitle || sn.short);
      snEl.append(sHead, sDesc);

      snEl.addEventListener("pointerenter", (ev) => {
        ev.stopPropagation();
        hoveredSub = { parent: n.id, id: sn.id };
        applyHighlightAndFilters();
      });
      snEl.addEventListener("pointerleave", (ev) => {
        ev.stopPropagation();
        if (hoveredSub && hoveredSub.parent === n.id && hoveredSub.id === sn.id) {
          hoveredSub = null;
          applyHighlightAndFilters();
        }
      });
      subNodesEl.append(snEl);
    }

    vp.append(subSvg, subNodesEl);
    card.replaceChildren(hdr, vp);
    return;
  }

  card.replaceChildren(head, body);
}

function topoOrderSubnodes(subnodes: SubNode[]): SubNode[] {
  if (subnodes.length <= 1) return [...subnodes];
  const idx = new Map(subnodes.map((s, i) => [s.id, i]));
  const indeg = new Map(subnodes.map((s) => [s.id, 0]));
  const adj = new Map<string, string[]>(subnodes.map((s) => [s.id, []]));
  const byId = new Map(subnodes.map((s) => [s.id, s]));
  for (const s of subnodes) {
    for (const need of s.needs) {
      if (!idx.has(need) || need === s.id) continue;
      adj.get(need)!.push(s.id);
      indeg.set(s.id, (indeg.get(s.id) ?? 0) + 1);
    }
  }
  const ready = subnodes.filter((s) => (indeg.get(s.id) ?? 0) === 0);
  const out: SubNode[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (idx.get(a.id) ?? 0) - (idx.get(b.id) ?? 0));
    const cur = ready.shift()!;
    out.push(cur);
    for (const dep of adj.get(cur.id) ?? []) {
      const next = (indeg.get(dep) ?? 1) - 1;
      indeg.set(dep, next);
      if (next === 0) ready.push(byId.get(dep)!);
    }
  }
  if (out.length < subnodes.length) {
    const seen = new Set(out.map((s) => s.id));
    for (const s of subnodes) if (!seen.has(s.id)) out.push(s);
  }
  return out;
}

function ringCellStatus(r: RingSummary): string {
  if (r.total > 0 && r.done === r.total) return "done";
  if (r.total > 0 && r.done + r.verified === r.total) return "verified";
  if (r.blocked > 0) return "blocked";
  if (r.active > 0) return "active";
  if (r.verifying > 0) return "verifying";
  if (r.verified > 0) return "verified";
  if (r.ready > 0) return "ready";
  return "unstarted";
}

function progressSummaryTooltip(label: string, p: ProgressCounts): string {
  const parts: string[] = [`${p.done} done`];
  if (p.verified > 0) parts.push(`${p.verified} verified`);
  if (p.verifying > 0) parts.push(`${p.verifying} verifying`);
  if (p.active > 0) parts.push(`${p.active} active`);
  if (p.ready > 0) parts.push(`${p.ready} ready`);
  if (p.blocked > 0) parts.push(`${p.blocked} blocked`);
  if (p.waiting > 0) parts.push(`${p.waiting} waiting`);
  if (p.deferred > 0) parts.push(`${p.deferred} deferred`);
  return `${label}: ${p.done + p.verified}/${p.total} completed (${parts.join(", ")})`;
}

function makeSummaryLabel(label: string, p: ProgressCounts): HTMLElement {
  const cell = el("div", "hier-summary");
  cell.append(
    el("span", "hier-summary-key", `${label}: `),
    el("b", "", `${p.done + p.verified}/${p.total}`),
  );
  cell.title = progressSummaryTooltip(label, p);
  return cell;
}

function renderHierarchyProgress(s: State): void {
  const sum = s.summary;
  waveBadge.textContent = sum.wave || "Live DAG";
  waveBadge.style.display = sum.wave ? "" : "none";

  if (s.problems.length > 0) {
    problemBtn.textContent = `${s.problems.length} DAG ${s.problems.length === 1 ? "problem" : "problems"}`;
    problemBtn.style.display = "";
  } else {
    problemBtn.style.display = "none";
  }

  hierProgress.replaceChildren();
  if (s.nodes.length === 0) return;

  const cmpGoals = (a: Node, b: Node) =>
    a.level - b.level || a.id.localeCompare(b.id, undefined, { numeric: true });

  const hasRings = sum.rings.length > 0;
  const groups: { ring: RingSummary | null; goals: Node[] }[] = [];
  if (hasRings) {
    for (const r of sum.rings) {
      const goals = s.nodes.filter((n) => n.ring === r.id).sort(cmpGoals);
      if (goals.length > 0) groups.push({ ring: r, goals });
    }
    const unringed = s.nodes.filter((n) => !n.ring).sort(cmpGoals);
    if (unringed.length > 0) groups.push({ ring: null, goals: unringed });
  } else {
    groups.push({ ring: null, goals: [...s.nodes].sort(cmpGoals) });
  }

  const slotsByGoal = new Map<string, number>();
  let totalSlots = 0;
  for (const grp of groups) {
    for (const g of grp.goals) {
      const slots = Math.max(1, g.subnodes.length);
      slotsByGoal.set(g.id, slots);
      totalSlots += slots;
    }
  }
  if (totalSlots === 0) return;

  const trackCols = `repeat(${totalSlots}, minmax(0, 1fr))`;

  // Row 1: Rings (spans across all child goals/tasks; click filters/focuses ring).
  if (hasRings) {
    const ringTrack = el("div", "hier-track rings");
    ringTrack.style.gridTemplateColumns = trackCols;
    for (const grp of groups) {
      let ringSlots = 0;
      let taskTotal = 0;
      let taskDoneVer = 0;
      for (const g of grp.goals) {
        ringSlots += slotsByGoal.get(g.id) ?? 1;
        taskTotal += g.subnodes.length;
        for (const sn of g.subnodes) {
          if (sn.state === "done" || sn.state === "verified") taskDoneVer++;
        }
      }
      if (grp.ring) {
        const r = grp.ring;
        const st = ringCellStatus(r);
        const btn = el(
          "button",
          `hier-cell ring ${st}${ringFilter === r.id ? " active-filter" : ""}`,
          r.id,
        );
        btn.type = "button";
        btn.dataset.ring = r.id;
        btn.style.gridColumn = `span ${ringSlots}`;
        const goalDoneVer = r.done + r.verified;
        const breakdown = r.verified > 0 ? ` (${r.done} done, ${r.verified} verified)` : "";
        btn.title = `${r.id} · ${r.name} — Goals: ${goalDoneVer}/${r.total}${breakdown}${taskTotal > 0 ? ` · Tasks: ${taskDoneVer}/${taskTotal}` : ""}`;
        btn.addEventListener("click", () => toggleRingFilter(r.id));
        ringTrack.append(btn);
      } else {
        const span = el("div", "hier-cell ring unstarted", "…");
        span.style.gridColumn = `span ${ringSlots}`;
        span.title = `Ungrouped goals (${grp.goals.length})`;
        ringTrack.append(span);
      }
    }
    const ringsProg: ProgressCounts = sum.ringsProgress ?? {
      total: sum.rings.length,
      done: sum.rings.filter((r) => r.total > 0 && r.done === r.total).length,
      verified: sum.rings.filter((r) => r.total > 0 && r.done < r.total && r.done + r.verified === r.total).length,
      verifying: sum.rings.filter((r) => r.verifying > 0).length,
      active: sum.rings.filter((r) => r.active > 0).length,
      ready: sum.rings.filter((r) => r.ready > 0).length,
      waiting: 0,
      deferred: 0,
      blocked: sum.rings.filter((r) => r.blocked > 0).length,
    };
    hierProgress.append(ringTrack, makeSummaryLabel("Rings", ringsProg));
  }

  // Row 2: Goals (each goal spans across its sub-tasks below; click selects & pans).
  const goalTrack = el("div", "hier-track goals");
  goalTrack.style.gridTemplateColumns = trackCols;
  for (const grp of groups) {
    for (const g of grp.goals) {
      const slots = slotsByGoal.get(g.id) ?? 1;
      const st = effectiveStatus(g);
      const cell = el("button", `hier-cell goal ${st}${selected === g.id ? " selected" : ""}`);
      cell.type = "button";
      cell.dataset.id = g.id;
      cell.style.gridColumn = `span ${slots}`;
      const stLabel = STATE_LABELS[st] ?? st;
      const ownerPart = g.owner && g.state !== "done" && g.state !== "verified" ? ` (@${g.owner})` : "";
      const taskDoneVer = g.subnodes.filter((sn) => sn.state === "done" || sn.state === "verified").length;
      const taskPart = g.subnodes.length > 0 ? ` — ${taskDoneVer}/${g.subnodes.length} tasks` : "";
      cell.title = `${g.id}: ${g.cleanTitle || g.title} [${stLabel}]${ownerPart}${taskPart}`;
      cell.setAttribute("aria-label", cell.title);
      cell.addEventListener("click", () => {
        select(g.id);
        fit([g.id, ...g.needs, ...g.dependents], 1.0);
      });
      goalTrack.append(cell);
    }
  }
  const goalsProg: ProgressCounts = sum.goals ?? {
    total: sum.total,
    done: sum.done,
    verified: sum.verified,
    verifying: sum.verifying,
    active: sum.active,
    ready: sum.ready,
    waiting: sum.waiting,
    deferred: sum.deferred,
    blocked: sum.blocked,
  };
  hierProgress.append(goalTrack, makeSummaryLabel("Goals", goalsProg));

  // Row 3: Tasks (uniform 1/N width; goals without sub-tasks get 1 slot to stay aligned).
  const tasksProg: ProgressCounts = sum.tasks ?? {
    total: sum.subnodeTotal,
    done: sum.subnodeDone,
    verified: 0,
    verifying: 0,
    active: 0,
    ready: 0,
    waiting: Math.max(0, sum.subnodeTotal - sum.subnodeDone),
    deferred: 0,
    blocked: 0,
  };
  if (tasksProg.total > 0) {
    const taskTrack = el("div", "hier-track tasks");
    taskTrack.style.gridTemplateColumns = trackCols;
    for (const grp of groups) {
      for (const g of grp.goals) {
        const parentActionable =
          g.state === "done" ||
          g.state === "verified" ||
          g.state === "verifying" ||
          g.state === "active" ||
          g.ready;
        if (g.subnodes.length === 0) {
          const st = effectiveStatus(g);
          const cell = el("button", `hier-cell task placeholder ${st}`);
          cell.type = "button";
          cell.dataset.parent = g.id;
          cell.style.gridColumn = "span 1";
          const stLabel = STATE_LABELS[st] ?? st;
          cell.title = `${g.id}: ${g.cleanTitle || g.title} [${stLabel}]`;
          cell.setAttribute("aria-label", cell.title);
          cell.addEventListener("click", () => {
            select(g.id);
            fit([g.id, ...g.needs, ...g.dependents], 1.0);
          });
          taskTrack.append(cell);
          continue;
        }
        const ordered = topoOrderSubnodes(g.subnodes);
        for (const sn of ordered) {
          const st = sn.state === "unstarted" ? (sn.ready && parentActionable ? "ready" : "unstarted") : sn.state;
          const cell = el("button", `hier-cell task ${st}`);
          cell.type = "button";
          cell.dataset.parent = g.id;
          cell.dataset.subid = sn.id;
          cell.style.gridColumn = "span 1";
          const stLabel = STATE_LABELS[st] ?? st;
          const ownerPart = sn.owner && sn.state !== "done" && sn.state !== "verified" ? ` (@${sn.owner})` : "";
          cell.title = `${g.id}/${sn.id}: ${sn.cleanTitle || sn.title} [${stLabel}]${ownerPart}`;
          cell.setAttribute("aria-label", cell.title);
          cell.addEventListener("click", () => {
            select(g.id);
            fit([g.id, ...g.needs, ...g.dependents], 1.0);
          });
          taskTrack.append(cell);
        }
      }
    }
    hierProgress.append(taskTrack, makeSummaryLabel("Tasks", tasksProg));
  }
  updateFilterChips();
}

let lastStatusHtml: string | null | undefined = undefined;
function renderStatusBox(s: State): void {
  const html = s.statusHtml ?? null;
  if (html === lastStatusHtml) return;
  lastStatusHtml = html;
  if (!html) {
    statusBox.replaceChildren();
    return;
  }
  const card = el("div", "status-card md-content");
  card.innerHTML = html;
  statusBox.replaceChildren(el("h2", "", "Status"), card);
}

function compareCompleted(a: Node, b: Node): number {
  const ta = a.completedAt ? Date.parse(a.completedAt) : NaN;
  const tb = b.completedAt ? Date.parse(b.completedAt) : NaN;
  const aHas = Number.isFinite(ta);
  const bHas = Number.isFinite(tb);
  if (aHas && bHas && ta !== tb) return tb - ta;
  if (aHas !== bHas) return aHas ? -1 : 1;
  if (a.completionOrder !== null && b.completionOrder !== null && a.completionOrder !== b.completionOrder) {
    return b.completionOrder - a.completionOrder;
  }
  if ((a.completionOrder !== null) !== (b.completionOrder !== null)) {
    return a.completionOrder !== null ? -1 : 1;
  }
  if (a.level !== b.level) return b.level - a.level;
  return b.id.localeCompare(a.id, undefined, { numeric: true });
}

function formatCompletedAt(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function renderLiveQueue(s: State): void {
  const prevScroll = queueBox.scrollTop;
  queueBox.replaceChildren(el("h2", "", "Live queue"));
  const completed = s.nodes.filter((n) => n.state === "done").sort(compareCompleted);
  const sections: [string, string, Node[]][] = [
    ["Active now", "active", s.nodes.filter((n) => n.state === "active")],
    ["Under verification", "verifying", s.nodes.filter((n) => n.state === "verifying")],
    ["Verified (queued to land)", "verified", s.nodes.filter((n) => n.state === "verified")],
    ["Ready next", "ready", s.nodes.filter((n) => n.ready)],
    ["Blocked", "blocked", s.nodes.filter((n) => n.state === "blocked")],
    ["Completed", "done", completed],
  ];
  for (const [heading, cls, items] of sections) {
    if (items.length === 0) continue;
    queueBox.append(el("div", `queue-head ${cls}`, `${heading} (${items.length})`));
    for (const n of items) {
      const isSelected = n.id === selected && !selectedSub;
      if (cls === "done") {
        const card = el("article", `queue-item done${isSelected ? " selected" : ""}`);
        card.setAttribute("role", "button");
        card.tabIndex = 0;
        const topLine = el("div", "queue-top");
        topLine.append(el("b", "", n.id));
        if (n.completedAt) {
          const ts = el("span", "queue-time", formatCompletedAt(n.completedAt));
          ts.title = n.completedAt;
          topLine.append(ts);
        }
        topLine.append(el("span", "queue-lvl", `L${n.level}`));
        card.append(topLine, el("div", "queue-desc", n.cleanTitle || n.short));
        if (n.completionHtml) {
          const note = el("div", "queue-completion md-content");
          note.innerHTML = n.completionHtml;
          card.append(note);
        }
        const activate = () => {
          select(n.id);
          fit([n.id, ...n.needs, ...n.dependents], 1.0);
        };
        card.addEventListener("click", (ev) => {
          const target = ev.target as HTMLElement | null;
          if (target?.closest("a")) return;
          if (window.getSelection()?.toString()) return;
          activate();
        });
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            activate();
          }
        });
        queueBox.append(card);
        continue;
      }

      const row = el("button", `queue-item ${cls}${isSelected ? " selected" : ""}`);
      row.type = "button";
      const topLine = el("div", "queue-top");
      topLine.append(el("b", "", n.id));
      if (n.owner && n.state !== "verified") {
        topLine.append(el("span", "queue-owner", `@${n.owner}`));
      }
      topLine.append(el("span", "queue-lvl", `L${n.level}`));
      row.append(topLine, el("div", "queue-desc", n.cleanTitle || n.short));
      row.addEventListener("click", () => {
        select(n.id);
        fit([n.id, ...n.needs, ...n.dependents], 1.0);
      });
      queueBox.append(row);
    }
  }
  queueBox.scrollTop = prevScroll;
}

function render(s: State): void {
  current = s;
  pageTitle = s.title || "Project Plan DAG";
  document.title = pageTitle;
  nodeById = new Map(s.nodes.map((n) => [n.id, n]));
  const live = new Set(s.nodes.map((n) => n.id));
  for (const [id, card] of cards) {
    if (!live.has(id)) {
      card.remove();
      cards.delete(id);
      filledFrom.delete(id);
    }
  }
  for (const n of s.nodes) {
    let card = cards.get(n.id);
    if (!card) {
      card = el("article");
      card.dataset.id = n.id;
      card.addEventListener("pointerenter", () => {
        if (hovered !== n.id) {
          hovered = n.id;
          applyHighlightAndFilters();
        }
      });
      card.addEventListener("pointerleave", () => {
        if (hovered === n.id) hovered = null;
        if (hoveredSub && hoveredSub.parent === n.id) hoveredSub = null;
        applyHighlightAndFilters();
      });
      cards.set(n.id, card);
      nodeLayer.append(card);
    }
    const p = positions.get(n.id);
    card.style.display = p ? "" : "none";
    if (!p) continue;
    const sublayout = showSubDags ? lastLayout?.sublayouts?.[n.id] : undefined;
    const hasSub = Boolean(sublayout && n.subnodes.length > 0);
    card.className = `node ${n.state}${n.ready ? " ready" : ""}${hasSub ? " has-subdag" : ""}${n.id === selected && !selectedSub ? " selected" : ""}`;
    card.style.left = `${p.x - p.w / 2}px`;
    card.style.top = `${p.y - p.h / 2}px`;
    card.style.width = `${p.w}px`;
    card.style.height = `${p.h}px`;
    card.title = `${n.id}: ${n.title}${n.files.length ? `\nFiles: ${n.files.join(", ")}` : ""}`;
    const from = `${showSubDags ? "1" : "0"}|${drawnKey}|${JSON.stringify(n)}`;
    if (filledFrom.get(n.id) !== from) {
      fill(card, n, sublayout);
      filledFrom.set(n.id, from);
    }
  }
  fitAllBtn.disabled = positions.size === 0 || live.size === 0;
  focusActiveBtn.disabled = !activeTarget(s.nodes, positions, null);
  if (lastLayout) drawBands(lastLayout, s);
  applyHighlightAndFilters();

  if (!placed && positions.size > 0) {
    placed = true;
    fit(focusIds(), 0.95);
  }

  renderHierarchyProgress(s);

  const sum = s.summary;
  counts.replaceChildren();
  stat(counts, "done", `${sum.done}/${sum.total}`);
  stat(counts, "verified", String(sum.verified), sum.verified > 0 ? "verified" : "");
  stat(counts, "verifying", String(sum.verifying), sum.verifying > 0 ? "verify" : "");
  stat(counts, "active", String(sum.active), sum.active > 0 ? "warn" : "");
  stat(counts, "ready", String(sum.ready), sum.ready > 0 ? "ready" : "");
  stat(counts, "waiting", String(sum.waiting));
  if (sum.deferred > 0) stat(counts, "deferred", String(sum.deferred));
  if (sum.blocked > 0) stat(counts, "blocked", String(sum.blocked), "bad");

  machine.replaceChildren();
  if (s.machine.head) {
    const label = s.machine.branch ? `${s.machine.branch} / origin` : "HEAD / origin";
    stat(machine, label, `${s.machine.head}${s.machine.origin ? ` / ${s.machine.origin}` : ""}`);
    if (s.machine.ahead > 0) stat(machine, "ahead", String(s.machine.ahead));
  }
  if (s.machine.load) stat(machine, "load", s.machine.load);

  renderStatusBox(s);
  renderLiveQueue(s);
  if (selectedSub) showSubDetail(selectedSub.parent, selectedSub.id);
  else if (selected) showDetail(selected);
}

function makeJumpChip(id: string): HTMLButtonElement {
  const target = nodeById.get(id);
  const st = target ? effectiveStatus(target) : "unstarted";
  const b = el("button", `jump-chip ${st}`, id);
  b.type = "button";
  if (target) b.title = target.cleanTitle || target.title;
  b.addEventListener("click", () => {
    select(id);
    const deps = target ? [...target.needs, ...target.dependents] : [];
    fit([id, ...deps], 1.0);
  });
  return b;
}

function makeSubJumpChip(parentId: string, sn: SubNode): HTMLButtonElement {
  const st = effectiveStatus(sn);
  const b = el("button", `jump-chip ${st}`, sn.id);
  b.type = "button";
  b.title = `${sn.id}: ${sn.cleanTitle || sn.title}`;
  b.addEventListener("click", () => {
    selectSub(parentId, sn.id);
    fit([parentId], 1.15);
  });
  return b;
}

function makeDetailCloseBtn(): HTMLButtonElement {
  const closeBtn = el("button", "detail-close", "×");
  closeBtn.type = "button";
  closeBtn.title = "Close inspector";
  closeBtn.setAttribute("aria-label", "Close inspector");
  closeBtn.addEventListener("click", () => select(null));
  return closeBtn;
}

function showProblems(): void {
  if (!current || current.problems.length === 0) return;
  selected = null;
  selectedSub = null;
  const heading = el("div", "detail-head");
  heading.append(el("h2", "", `Validation problems (${current.problems.length})`), makeDetailCloseBtn());
  detail.replaceChildren(heading);
  for (const p of current.problems) detail.append(el("div", "problem-item", p));
}

function showSubDetail(parentId: string, subId: string): void {
  const parent = nodeById.get(parentId);
  const sn = parent?.subnodes.find((s) => s.id === subId);
  if (!parent || !sn) {
    detail.replaceChildren();
    return;
  }

  const heading = el("div", "detail-head");
  const backBtn = el("button", "back-chip", `← ${parent.id}`);
  backBtn.type = "button";
  backBtn.title = `Back to parent ${parent.id}`;
  backBtn.addEventListener("click", () => select(parent.id));
  heading.append(backBtn, el("h2", "", sn.id));
  const stKey = effectiveStatus(sn);
  heading.append(el("span", `chip ${stKey}`, STATE_LABELS[stKey] ?? stKey), makeDetailCloseBtn());

  detail.replaceChildren(heading, el("p", "detail-title", sn.cleanTitle || sn.title));

  const facts = el("div", "stats");
  stat(facts, "parent", parent.id);
  stat(
    facts,
    "owner",
    sn.state === "verified"
      ? "queued to land"
      : sn.owner
        ? `@${sn.owner}`
        : parent.state !== "verified" && parent.owner
          ? `@${parent.owner}`
          : "none",
  );
  stat(facts, "needs", String(sn.needs.length));
  stat(facts, "unblocks", String(sn.dependents.length));
  detail.append(facts);

  if (sn.files.length > 0) {
    const fRow = el("div", "detail-group");
    fRow.append(el("span", "group-label", "Files:"));
    const pills = el("div", "pill-list");
    for (const f of sn.files) pills.append(el("code", "file-pill", f));
    fRow.append(pills);
    detail.append(fRow);
  }
  const subMap = new Map(parent.subnodes.map((s) => [s.id, s]));
  if (sn.needs.length > 0) {
    const up = el("div", "detail-group");
    up.append(el("span", "group-label", `Intra-box prerequisites (${sn.needs.length}):`));
    const pills = el("div", "pill-list");
    for (const req of sn.needs) {
      const target = subMap.get(req);
      if (target) pills.append(makeSubJumpChip(parent.id, target));
    }
    up.append(pills);
    detail.append(up);
  }
  if (sn.dependents.length > 0) {
    const down = el("div", "detail-group");
    down.append(el("span", "group-label", `Intra-box unblocks (${sn.dependents.length}):`));
    const pills = el("div", "pill-list");
    for (const dep of sn.dependents) {
      const target = subMap.get(dep);
      if (target) pills.append(makeSubJumpChip(parent.id, target));
    }
    down.append(pills);
    detail.append(down);
  }
}

function showDetail(id: string): void {
  const n = nodeById.get(id);
  if (!n) {
    detail.replaceChildren();
    return;
  }

  const heading = el("div", "detail-head");
  heading.append(el("h2", "", n.id));
  if (n.ring) {
    const rInfo = current?.summary.rings.find((r) => r.id === n.ring);
    heading.append(el("span", "ring-tag", rInfo ? `${rInfo.id} · ${rInfo.name}` : n.ring));
  }
  const stKey = effectiveStatus(n);
  heading.append(el("span", `chip ${stKey}`, STATE_LABELS[stKey] ?? stKey), makeDetailCloseBtn());

  detail.replaceChildren(heading, el("p", "detail-title", n.cleanTitle || n.title));

  const facts = el("div", "stats");
  stat(facts, "level", `L${n.level}`);
  stat(facts, "size", n.size || "–");
  stat(facts, "owner", n.state === "verified" ? "queued to land" : n.owner ? `@${n.owner}` : "none");
  stat(facts, "hard", n.hard ? "yes" : "no", n.hard ? "bad" : "");
  detail.append(facts);

  if (n.completedAt || n.completionHtml) {
    const cRow = el("div", "detail-group");
    const cHead = el("div", "detail-completion-head");
    cHead.append(el("span", "group-label", "Completion update:"));
    if (n.completedAt) {
      const ts = el("span", "queue-time", formatCompletedAt(n.completedAt));
      ts.title = n.completedAt;
      cHead.append(ts);
    }
    cRow.append(cHead);
    if (n.completionHtml) {
      const body = el("div", "detail-completion md-content");
      body.innerHTML = n.completionHtml;
      cRow.append(body);
    }
    detail.append(cRow);
  }

  if (n.files.length > 0) {
    const fRow = el("div", "detail-group");
    fRow.append(el("span", "group-label", "Files / modules:"));
    const pills = el("div", "pill-list");
    for (const f of n.files) pills.append(el("code", "file-pill", f));
    fRow.append(pills);
    detail.append(fRow);
  }
  if (n.subnodes.length > 0) {
    const mRow = el("div", "detail-group");
    const doneCount = n.subnodes.filter((s) => s.state === "done").length;
    mRow.append(el("span", "group-label", `Module sub-DAG (${doneCount}/${n.subnodes.length} done):`));
    const pills = el("div", "pill-list");
    for (const sn of n.subnodes) pills.append(makeSubJumpChip(n.id, sn));
    mRow.append(pills);
    detail.append(mRow);
  }
  if (n.needs.length > 0) {
    const up = el("div", "detail-group");
    up.append(el("span", "group-label", `Prerequisites (${n.needs.length}):`));
    const pills = el("div", "pill-list");
    for (const req of n.needs) pills.append(makeJumpChip(req));
    up.append(pills);
    detail.append(up);
  }
  if (n.dependents.length > 0) {
    const down = el("div", "detail-group");
    down.append(el("span", "group-label", `Unblocks (${n.dependents.length}):`));
    const pills = el("div", "pill-list");
    for (const dep of n.dependents) pills.append(makeJumpChip(dep));
    down.append(pills);
    detail.append(down);
  }
}

function selectSub(parentId: string, subId: string): void {
  selected = parentId;
  selectedSub = { parent: parentId, id: subId };
  for (const [, card] of cards) card.classList.remove("selected");
  updateFilterChips();
  applyHighlightAndFilters();
  if (current) renderLiveQueue(current);
  showSubDetail(parentId, subId);
}

function select(id: string | null): void {
  selected = id;
  selectedSub = null;
  for (const [cid, card] of cards) card.classList.toggle("selected", cid === id);
  updateFilterChips();
  applyHighlightAndFilters();
  if (current) renderLiveQueue(current);
  if (id) showDetail(id);
  else detail.replaceChildren();
}

let lastGood = 0;
function lost(): void {
  titleEl.textContent =
    lastGood === 0 ? `${pageTitle}: no server` : `${pageTitle}: server lost ${duration(Date.now() - lastGood)} ago`;
  titleEl.classList.add("lost");
}

let reading = false;
let again = false;
async function refresh(): Promise<void> {
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  try {
    const res = await fetch("/api/state");
    if (!res.ok) throw new Error(String(res.status));
    const s = await res.json() as State;
    await relayout(s);
    render(s);
    lastGood = Date.now();
    titleEl.textContent = layoutNote ? `${pageTitle}: ${layoutNote}` : pageTitle;
    titleEl.classList.remove("lost");
  } catch {
    lost();
  }
  reading = false;
  if (again) {
    again = false;
    void refresh();
  }
}

const events = new EventSource("/api/events");
events.addEventListener("open", () => void refresh());
events.addEventListener("message", () => {
  if (document.visibilityState === "visible") void refresh();
});
events.addEventListener("error", () => lost());
setInterval(() => {
  if (document.visibilityState === "visible") void refresh();
}, TICK_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refresh();
});
