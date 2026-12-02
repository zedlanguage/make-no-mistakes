import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { Box, Graph, Layout } from "./layout.ts";
import { createAppServer, parseCliArgs } from "./server.ts";

const root = join(import.meta.dirname, "..");

describe("parseCliArgs", () => {
  it("parses flags, env fallbacks, help, and rejects bad inputs", () => {
    const help = parseCliArgs(["--help"], {});
    assert.deepEqual(help, { help: true });

    const fromFlags = parseCliArgs(
      [
        "--plan",
        "examples/sample_plan_dag.md",
        "--repo",
        ".",
        "--port",
        "4400",
        "--host",
        "0.0.0.0",
        "--title",
        "Custom DAG",
        "--cache",
        "/tmp/custom-cache.json",
      ],
      {},
    );
    assert.ok(!("help" in fromFlags));
    assert.equal(fromFlags.planPath, resolve("examples/sample_plan_dag.md"));
    assert.equal(fromFlags.repoDir, resolve("."));
    assert.equal(fromFlags.port, 4400);
    assert.equal(fromFlags.host, "0.0.0.0");
    assert.equal(fromFlags.title, "Custom DAG");
    assert.equal(fromFlags.cachePath, resolve("/tmp/custom-cache.json"));

    const fromEnv = parseCliArgs([], {
      DAG_PLAN: "examples/sample_plan_dag.md",
      PORT: "4500",
      HOST: "127.0.0.1",
      DAG_TITLE: "Env Title",
    });
    assert.ok(!("help" in fromEnv));
    assert.equal(fromEnv.port, 4500);
    assert.equal(fromEnv.title, "Env Title");

    assert.throws(() => parseCliArgs(["--unknown"], {}), /unknown option/);
    assert.throws(() => parseCliArgs(["--port"], {}), /missing value/);
    assert.throws(() => parseCliArgs(["--port", "99999"], {}), /invalid port/);
  });
});

describe("HTTP + SSE server integration", () => {
  it("serves UI assets, /api/state, /api/layout (compound + compact), 404/405, and SSE live reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "make-no-mistakes-test-"));
    const planCopy = join(dir, "plan_dag.md");
    const cacheFile = join(dir, "cache.json");
    const sampleMd = readFileSync(join(root, "examples/sample_plan_dag.md"), "utf8");
    writeFileSync(planCopy, sampleMd, "utf8");

    const app = await createAppServer({
      planPath: planCopy,
      repoDir: "",
      port: 0,
      host: "127.0.0.1",
      title: "",
      cachePath: cacheFile,
    });

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, "127.0.0.1", () => resolveListen());
    });

    try {
      const addr = app.server.address() as AddressInfo;
      const base = `http://127.0.0.1:${addr.port}`;

      // Root HTML page with dynamic title.
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("<title>Atlas Embedded Storage Engine Plan DAG</title>"));

      // CSS & stripped browser client JS.
      const cssRes = await fetch(`${base}/style.css`);
      assert.equal(cssRes.status, 200);
      assert.ok((await cssRes.text()).includes(".ring-band"));

      const jsRes = await fetch(`${base}/client.js`);
      assert.equal(jsRes.status, 200);
      const clientJs = await jsRes.text();
      assert.ok(clientJs.includes("EventSource"));
      const viewportRes = await fetch(`${base}/viewport.js`);
      assert.equal(viewportRes.status, 200);
      assert.match(viewportRes.headers.get("content-type")!, /^text\/javascript/);
      const module = await import(`data:text/javascript,${encodeURIComponent(await viewportRes.text())}`);
      assert.equal(typeof module.fitView, "function");

      // /api/state returns validated sample state with zero problems and no repo metadata.
      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 200);
      const state = (await stateRes.json()) as {
        title: string;
        statusMarkdown: string | null;
        statusHtml: string | null;
        problems: string[];
        summary: {
          ringOrder: string[];
          total: number;
          subdagParents: number;
          subnodeTotal: number;
          ringsProgress: { total: number; done: number; verified: number; active: number; waiting: number };
          goals: { total: number; done: number; verified: number; verifying: number; active: number };
          tasks: { total: number; done: number; verified: number; verifying: number; active: number };
        };
        nodes: {
          id: string;
          ring: string;
          needs: string[];
          completedAt: string | null;
          completionOrder: number | null;
          completionMarkdown: string | null;
          completionHtml: string | null;
          subnodes: { id: string }[];
          subedges: { from: string; to: string }[];
        }[];
        machine: { head: string | null };
      };
      assert.equal(state.title, "Atlas Embedded Storage Engine Plan DAG");
      assert.ok(state.statusMarkdown && state.statusMarkdown.includes("### Wave 2 Snapshot"));
      assert.ok(state.statusHtml && state.statusHtml.includes("<h3>Wave 2 Snapshot</h3>"));
      assert.deepEqual(state.problems, []);
      assert.equal(state.summary.total, 9);
      assert.equal(state.summary.subdagParents, 5);
      assert.equal(state.summary.subnodeTotal, 16);
      assert.deepEqual(
        {
          total: state.summary.ringsProgress.total,
          done: state.summary.ringsProgress.done,
          verified: state.summary.ringsProgress.verified,
          active: state.summary.ringsProgress.active,
          waiting: state.summary.ringsProgress.waiting,
        },
        { total: 3, done: 1, verified: 0, active: 1, waiting: 1 },
      );
      assert.deepEqual(
        {
          total: state.summary.goals.total,
          done: state.summary.goals.done,
          verified: state.summary.goals.verified,
          verifying: state.summary.goals.verifying,
          active: state.summary.goals.active,
        },
        { total: 9, done: 3, verified: 1, verifying: 1, active: 1 },
      );
      assert.deepEqual(
        {
          total: state.summary.tasks.total,
          done: state.summary.tasks.done,
          verified: state.summary.tasks.verified,
          verifying: state.summary.tasks.verifying,
          active: state.summary.tasks.active,
        },
        { total: 16, done: 12, verified: 1, verifying: 1, active: 1 },
      );
      assert.equal(state.machine.head, null);

      const r003 = state.nodes.find((n) => n.id === "R0-03");
      assert.ok(r003);
      assert.equal(r003.completedAt, "2026-11-29T19:10:00Z");
      assert.equal(r003.completionOrder, 2);
      assert.ok(r003.completionMarkdown?.includes("92/92"));
      assert.ok(r003.completionHtml?.includes("<code>92/92</code>"));

      // POST /api/layout for compound and compact modes.
      const buildGraph = (compound: boolean): Graph => ({
        groupOrder: state.summary.ringOrder,
        nodes: state.nodes.map((n): Box => {
          const b: Box = { id: n.id, w: 320, h: 112, group: n.ring };
          if (compound && n.subnodes.length > 0) {
            b.w = 340;
            b.headerH = 92;
            b.subdag = {
              nodes: n.subnodes.map((s) => ({ id: s.id, w: 136, h: 50 })),
              edges: n.subedges.map((e): [string, string] => [e.from, e.to]),
            };
          }
          return b;
        }),
        edges: state.nodes.flatMap((n) => n.needs.map((p): [string, string] => [p, n.id])),
      });

      for (const mode of ["compound", "compact"] as const) {
        const graph = buildGraph(mode === "compound");
        let fresh = false;
        let layout: Layout | null = null;
        const deadline = Date.now() + 10_000;
        while (!fresh && Date.now() < deadline) {
          const r = await fetch(`${base}/api/layout`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode, graph }),
          });
          assert.equal(r.status, 200);
          const body = (await r.json()) as { fresh: boolean; layout: Layout | null; error?: string };
          assert.equal(body.error, undefined);
          fresh = body.fresh;
          layout = body.layout;
          if (!fresh) await new Promise((w) => setTimeout(w, 30));
        }
        assert.equal(fresh, true, `${mode} layout did not finish in time`);
        assert.ok(layout);
        assert.equal(Object.keys(layout.boxes).length, 9);
        assert.equal(layout.bands?.length, 3);
        if (mode === "compound") assert.equal(Object.keys(layout.sublayouts ?? {}).length, 5);

        const statusRes = await fetch(`${base}/api/layout?mode=${mode}`);
        assert.equal(statusRes.status, 200);
        const st = (await statusRes.json()) as { fresh: boolean; failed: boolean };
        assert.equal(st.fresh, true);
        assert.equal(st.failed, false);
      }

      // 405 and 404 responses.
      const methodRes = await fetch(`${base}/api/layout`, { method: "DELETE" });
      assert.equal(methodRes.status, 405);
      const notFoundRes = await fetch(`${base}/does-not-exist`);
      assert.equal(notFoundRes.status, 404);

      // Live SSE change event when plan_dag.md is modified dynamically (adding a ring, goal, and tasks).
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const readUntilChange = async (minCount: number) => {
        const deadline = Date.now() + 4_000;
        while ((buf.match(/data: change/g)?.length ?? 0) < minCount && Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((r) =>
              setTimeout(() => r({ done: true, value: undefined }), 500),
            ),
          ]);
          if (chunk.value) buf += decoder.decode(chunk.value, { stream: true });
        }
        assert.ok(
          (buf.match(/data: change/g)?.length ?? 0) >= minCount,
          `expected >= ${minCount} SSE change events, got: ${buf}`,
        );
      };

      // Wait for initial retry header before editing file.
      const firstChunk = await reader.read();
      buf += decoder.decode(firstChunk.value, { stream: true });
      assert.ok(buf.includes("retry:"));

      // Add a new ring (R3), a new goal (R3-01), and 2 new tasks inside R3-01.
      const expandedMd = sampleMd
        .replace(
          "| R2 | Replication & Tooling |",
          "| R2 | Replication & Tooling |\n| R3 | Cloud Extensions |",
        )
        .replace(
          "| 4 | R2-02 | Prometheus metrics exporter and live inspection CLI | S | no | R1-04 | `crates/atlas-ops/` |",
          "| 4 | R2-02 | Prometheus metrics exporter and live inspection CLI | S | no | R1-04 | `crates/atlas-ops/` |\n| 5 | R3-01 | Remote snapshot shipping | M | no | R2-01, R2-02 | `crates/atlas-cloud/` |",
        )
        .replace(
          "| R1-03 | api | Public get, scan, and batch-write engine facade | merge-iter | `crates/atlas-query/src/lib.rs` |",
          "| R1-03 | api | Public get, scan, and batch-write engine facade | merge-iter | `crates/atlas-query/src/lib.rs` |\n| R3-01 | upload | Chunked snapshot uploader | none | `crates/atlas-cloud/src/upload.rs` |\n| R3-01 | verify | Remote manifest verification | upload | `crates/atlas-cloud/src/verify.rs` |",
        );
      writeFileSync(planCopy, expandedMd, "utf8");
      await readUntilChange(1);

      const expandedState = (await (await fetch(`${base}/api/state`)).json()) as typeof state;
      assert.deepEqual(expandedState.problems, []);
      assert.equal(expandedState.summary.ringsProgress.total, 4);
      assert.equal(expandedState.summary.goals.total, 10);
      assert.equal(expandedState.summary.tasks.total, 18);

      // Remove the added ring/goal/tasks and mark R1-01 Done: counts and nodes shrink cleanly with zero stale entries.
      const shrunkMd = sampleMd
        .replace("| 2 | R1-01 | Verified:", "| 2 | R1-01 | Done:")
        .replace("| R1-01 | reader | Verified:", "| R1-01 | reader | Done:");
      writeFileSync(planCopy, shrunkMd, "utf8");
      await readUntilChange(2);

      const shrunkState = (await (await fetch(`${base}/api/state`)).json()) as typeof state;
      assert.deepEqual(shrunkState.problems, []);
      assert.equal(shrunkState.summary.ringsProgress.total, 3);
      assert.equal(shrunkState.summary.goals.total, 9);
      assert.equal(shrunkState.summary.goals.done, 4);
      assert.equal(shrunkState.summary.tasks.total, 16);
      assert.equal(shrunkState.summary.tasks.done, 13);
      sseController.abort();

      // Removing ## Status and ## Completion log cleanly returns null fields in /api/state.
      const withoutExtras = sampleMd
        .replace(/## Status[\s\S]*?(?=## Rings)/, "")
        .replace(/## Completion log[\s\S]*$/, "");
      writeFileSync(planCopy, withoutExtras, "utf8");
      const minimalState = (await (await fetch(`${base}/api/state`)).json()) as {
        statusMarkdown: string | null;
        statusHtml: string | null;
        nodes: {
          id: string;
          completedAt: string | null;
          completionOrder: number | null;
          completionMarkdown: string | null;
          completionHtml: string | null;
        }[];
      };
      assert.equal(minimalState.statusMarkdown, null);
      assert.equal(minimalState.statusHtml, null);
      assert.ok(
        minimalState.nodes.every(
          (n) =>
            n.completedAt === null &&
            n.completionOrder === null &&
            n.completionMarkdown === null &&
            n.completionHtml === null,
        ),
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
