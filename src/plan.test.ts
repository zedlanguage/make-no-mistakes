import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildPlanState,
  compareCompletedNodes,
  parseCompletionLog,
  parseCompletionTimestamp,
  parsePlan,
  parseRings,
  parseStatusSection,
  parseSubPlan,
  parseTitle,
  parseTitleStatus,
  parseWaveHint,
  ringOf,
  shortLabel,
  sortCompletedNodes,
  splitUnescapedPipes,
} from "./plan.ts";

const root = join(import.meta.dirname, "..");

describe("plan parsing helpers", () => {
  it("parses H1 title, wave hint, and escaped pipes", () => {
    const md = `# Atlas Engine DAG\n\nCurrent wave: Wave 2 · Core Storage\n`;
    assert.equal(parseTitle(md), "Atlas Engine DAG");
    assert.equal(parseWaveHint(md), "Wave 2 · Core Storage");
    assert.equal(parseTitle("No heading here"), "Project Plan DAG");
    assert.deepEqual(splitUnescapedPipes("| a \\| b | c |"), ["", " a \\| b ", " c ", ""]);
  });

  it("parses Rings, Layers, and Phases headings", () => {
    const rings = parseRings(`## Rings\n| Ring | Title |\n| --- | --- |\n| R0 | Foundation |\n| R10 | Ecosystem |\n`);
    assert.deepEqual(rings, [
      { id: "R0", name: "Foundation" },
      { id: "R10", name: "Ecosystem" },
    ]);

    const phases = parseRings(`## Phases\n| Phase | Title |\n| --- | --- |\n| P1 | Ingestion \\| Parse |\n| P2 | Query |\n`);
    assert.deepEqual(phases, [
      { id: "P1", name: "Ingestion | Parse" },
      { id: "P2", name: "Query" },
    ]);

    const layers = parseRings(`## Layers\n| Layer | Title |\n| --- | --- |\n| CORE | Core Kernel |\n`);
    assert.deepEqual(layers, [{ id: "CORE", name: "Core Kernel" }]);
  });

  it("resolves ring IDs longest-prefix-first and falls back to generic prefixes", () => {
    const declared = [
      { id: "R1", name: "Core" },
      { id: "R10", name: "Extra" },
      { id: "CORE", name: "Kernel" },
    ];
    assert.equal(ringOf("R10-01", declared), "R10");
    assert.equal(ringOf("R1-02a", declared), "R1");
    assert.equal(ringOf("CORE_03", declared), "CORE");
    assert.equal(ringOf("P2-04", []), "P2");
    assert.equal(ringOf("API-01", []), "API");
    assert.equal(ringOf("1234", []), "");
  });

  it("parses every title status prefix and strips owner on Done and Verified", () => {
    assert.deepEqual(parseTitleStatus("Done: Build WAL"), {
      state: "done",
      owner: "",
      clean: "Build WAL",
    });
    assert.deepEqual(parseTitleStatus("Done [alice]: Build WAL"), {
      state: "done",
      owner: "",
      clean: "Build WAL",
    });
    assert.deepEqual(parseTitleStatus("Verified: WAL replay"), {
      state: "verified",
      owner: "",
      clean: "WAL replay",
    });
    assert.deepEqual(parseTitleStatus("Verified [reviewer]: WAL replay"), {
      state: "verified",
      owner: "",
      clean: "WAL replay",
    });
    assert.deepEqual(parseTitleStatus("Verifying [qa]: Compaction"), {
      state: "verifying",
      owner: "qa",
      clean: "Compaction",
    });
    assert.deepEqual(parseTitleStatus("Active [w-1]: Query planner"), {
      state: "active",
      owner: "w-1",
      clean: "Query planner",
    });
    assert.deepEqual(parseTitleStatus("Blocked [w-2]: Needs spec"), {
      state: "blocked",
      owner: "w-2",
      clean: "Needs spec",
    });
    assert.deepEqual(parseTitleStatus("Waiting [ops]: Infra"), {
      state: "waiting",
      owner: "ops",
      clean: "Infra",
    });
    assert.deepEqual(parseTitleStatus("Deferred: Nice to have"), {
      state: "waiting",
      owner: "",
      clean: "Nice to have",
    });
    assert.deepEqual(parseTitleStatus("Plain unstarted item"), {
      state: null,
      owner: "",
      clean: "Plain unstarted item",
    });
  });

  it("shortens long titles cleanly", () => {
    assert.equal(shortLabel("Active [w]: `wal`: write-ahead log framing"), "wal: write-ahead log framing");
    assert.equal(shortLabel("Active [w]: Storage engine: write-ahead log framing"), "Storage engine");
    const long = shortLabel("Implement deterministic multi-threaded lock-free concurrent B-tree compaction engine");
    assert.ok(long.endsWith("…"));
    assert.ok(long.length <= 42);
  });
});

describe("sample_plan_dag.md validation", () => {
  it("extracts optional ## Status stopping at # or ## while ignoring hashes inside code fences", () => {
    assert.equal(parseStatusSection("# Plan\n\n## Rings\n"), null);
    assert.equal(parseStatusSection("# Plan\n\n## Status\n\n## Rings\n"), null);

    const md = `# Plan

## Status

### Active Focus

Working on \`core\`.

\`\`\`bash
# top-level hash inside code fence
## second-level hash inside code fence
echo ok
\`\`\`

- Bullet after fence

## Rings
| Ring | Title |
|---|---|
| R0 | Base |
`;
    const status = parseStatusSection(md);
    assert.ok(status !== null);
    assert.ok(status.includes("### Active Focus"));
    assert.ok(status.includes("## second-level hash inside code fence"));
    assert.ok(status.includes("- Bullet after fence"));
    assert.equal(status.includes("## Rings"), false);

    // Also terminates cleanly on a top-level `# ` heading.
    const h1Stop = parseStatusSection("# Plan\n\n## Status\nHello\n# Next Doc\nIgnored\n");
    assert.equal(h1Stop, "Hello");
  });

  it("parses examples/sample_plan_dag.md with zero problems and exact counts", () => {
    const md = readFileSync(join(root, "examples/sample_plan_dag.md"), "utf8");
    const state = buildPlanState(md);
    assert.deepEqual(state.problems, []);
    assert.equal(state.title, "Atlas Embedded Storage Engine Plan DAG");
    assert.ok(state.statusMarkdown && state.statusMarkdown.includes("### Wave 2 Snapshot"));
    assert.ok(state.statusHtml && state.statusHtml.includes("<h3>Wave 2 Snapshot</h3>"));
    assert.ok(state.statusHtml.includes("<blockquote>"));
    assert.equal(state.summary.wave, "Wave 2 (R1 Core Storage & Query Engine)");
    assert.deepEqual(state.summary.ringOrder, ["R0", "R1", "R2"]);
    assert.equal(state.nodes.length, 9);
    assert.equal(state.summary.done, 3);
    assert.equal(state.summary.verified, 1);
    assert.equal(state.summary.verifying, 1);
    assert.equal(state.summary.active, 1);
    assert.equal(state.summary.ready, 0);
    assert.equal(state.summary.waiting, 3);
    assert.equal(state.summary.subdagParents, 5);
    assert.equal(state.summary.subnodeTotal, 16);
    assert.deepEqual(state.summary.ringsProgress, {
      total: 3,
      done: 1,
      verified: 0,
      verifying: 0,
      active: 1,
      ready: 0,
      waiting: 1,
      deferred: 0,
      blocked: 0,
    });
    assert.deepEqual(state.summary.goals, {
      total: 9,
      done: 3,
      verified: 1,
      verifying: 1,
      active: 1,
      ready: 0,
      waiting: 3,
      deferred: 0,
      blocked: 0,
    });
    assert.deepEqual(state.summary.tasks, {
      total: 16,
      done: 12,
      verified: 1,
      verifying: 1,
      active: 1,
      ready: 0,
      waiting: 1,
      deferred: 0,
      blocked: 0,
    });

    const verified = state.nodes.find((n) => n.id === "R1-01");
    assert.ok(verified);
    assert.equal(verified.state, "verified");
    assert.equal(verified.owner, "");
    assert.equal(verified.completedAt, null);
    assert.equal(verified.completionOrder, null);
    assert.equal(verified.completionMarkdown, null);
    assert.equal(verified.completionHtml, null);
    assert.equal(verified.subnodes.length, 4);
    assert.ok(verified.subnodes.every((s) => (s.state === "done" || s.state === "verified") && s.owner === ""));

    const doneNodes = sortCompletedNodes(state.nodes.filter((n) => n.state === "done"));
    assert.deepEqual(
      doneNodes.map((n) => n.id),
      ["R0-03", "R0-02", "R0-01"],
    );
    assert.equal(doneNodes[0].completedAt, "2026-11-29T19:10:00Z");
    assert.equal(doneNodes[0].completionOrder, 2);
    assert.ok(doneNodes[0].completionHtml?.includes("92/92"));
  });

  it("parses completion timestamps strictly and supports all ## Completion log heading separators and code fences", () => {
    assert.equal(parseCompletionTimestamp("2026-11-30T00:47Z")?.iso, "2026-11-30T00:47:00Z");
    assert.equal(parseCompletionTimestamp("2026-11-30 00:47")?.iso, "2026-11-30T00:47:00Z");
    assert.equal(parseCompletionTimestamp("2026-11-30 00:47:19 UTC")?.iso, "2026-11-30T00:47:19Z");
    assert.equal(parseCompletionTimestamp("2026-11-30T00:47:19-07:00")?.iso, "2026-11-30T07:47:19Z");
    assert.equal(parseCompletionTimestamp("2026-11-30T00:47:19+0200")?.iso, "2026-11-29T22:47:19Z");
    assert.equal(parseCompletionTimestamp("2026-11-30")?.iso, "2026-11-30");
    assert.equal(parseCompletionTimestamp("2026-02-30T12:00Z"), null);
    assert.equal(parseCompletionTimestamp("2026-11-30T25:00Z"), null);
    assert.equal(parseCompletionTimestamp("not-a-timestamp"), null);

    const md = `# Log Test

## Completion log

### R0-01 — 2026-11-28T10:00Z
First entry with **bold** metrics.

\`\`\`bash
# comment inside fence
## heading inside fence
### fake entry inside fence
echo ok
\`\`\`

### R0-02 -- 2026-11-28 14:30
Second entry.

### R0-03 - 2026-11-29T08:15:30-07:00
Third entry with offset.

### R0-04 | 2026-11-29
Date-only entry.

### \`R0-05\` (2026-11-30T01:05Z)
Parenthesized timestamp.

### R0-06
Untimestamped entry with \`code\` and <script>xss</script>.

## Notes
Trailing section ignored.
`;
    const entries = parseCompletionLog(md);
    assert.equal(entries.length, 6);
    assert.equal(entries[0].id, "R0-01");
    assert.equal(entries[0].completedAt, "2026-11-28T10:00:00Z");
    assert.ok(entries[0].markdown?.includes("### fake entry inside fence"));
    assert.equal(entries[1].id, "R0-02");
    assert.equal(entries[1].completedAt, "2026-11-28T14:30:00Z");
    assert.equal(entries[2].id, "R0-03");
    assert.equal(entries[2].completedAt, "2026-11-29T15:15:30Z");
    assert.equal(entries[3].id, "R0-04");
    assert.equal(entries[3].completedAt, "2026-11-29");
    assert.equal(entries[4].id, "R0-05");
    assert.equal(entries[4].completedAt, "2026-11-30T01:05:00Z");
    assert.equal(entries[5].id, "R0-06");
    assert.equal(entries[5].completedAt, null);
    assert.equal(entries[5].invalidTimestamp, false);
    assert.equal(entries[5].order, 5);
  });

  it("sorts completed items in reverse chronological order and validates completion log problems", () => {
    const md = `# Sort Test

## Items by level
| Level | Id | Title | Size | Hard | Needs | Files |
|---|---|---|---|---|---|---|
| 0 | R0-01 | Done: First | S | no | none | a |
| 1 | R0-02 | Done: Second | S | no | R0-01 | b |
| 1 | R0-03 | Done: Third | S | no | R0-01 | c |
| 1 | R0-04 | Done: Fourth | S | no | R0-01 | d |
| 2 | R1-01 | Done: Fifth | S | no | R0-02 | e |
| 2 | R1-02 | Done: Sixth | S | no | R0-02 | f |

## Completion log

### R0-01 — 2026-11-28T12:00Z
Oldest timestamped.

### R0-02 — 2026-11-29T12:00Z
Tied timestamp, earlier log entry.

### R0-03 — 2026-11-29T12:00Z
Tied timestamp, later log entry with <img src=x onerror=1>.

### R0-04
Untimestamped but logged.

### R0-01 — 2026-11-30T00:00Z
Duplicate entry should be flagged.

### GHOST — 2026-11-30T00:00Z
Unknown item should be flagged.

### R1-01 — not-a-date
Invalid timestamp should be flagged.
`;
    const state = buildPlanState(md);
    assert.ok(state.problems.some((p) => p.includes("COMPLETION LOG DUPLICATE ID: R0-01")));
    assert.ok(state.problems.some((p) => p.includes("COMPLETION LOG UNKNOWN ID: GHOST")));
    assert.ok(state.problems.some((p) => p.includes("COMPLETION LOG INVALID TIMESTAMP: R1-01")));

    // Timestamped newest first (R0-03 before R0-02 on tie via higher completionOrder, then R0-01),
    // then untimestamped logged entries in reverse log order (R1-01 order 6 before R0-04 order 3),
    // then unlogged items (R1-02).
    const sorted = sortCompletedNodes(state.nodes);
    assert.deepEqual(
      sorted.map((n) => n.id),
      ["R0-03", "R0-02", "R0-01", "R1-01", "R0-04", "R1-02"],
    );
    assert.ok(compareCompletedNodes(sorted[0], sorted[1]) < 0);

    const r003 = state.nodes.find((n) => n.id === "R0-03")!;
    assert.equal(r003.completionHtml?.includes("<img"), false);
    assert.ok(r003.completionHtml?.includes("&lt;img"));
  });

  it("computes ready state accurately for macro and sub-DAG nodes", () => {
    const md = `# Ready Test
## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | Done: Base | S | no | none | a.ts |
| 1 | R1-01 | Ready item | S | no | R0-01 | b.ts |
| 2 | R1-02 | Waiting item | S | no | R1-01 | c.ts |

## Module sub-DAGs
| Parent | Id | Title | Needs | Files |
| --- | --- | --- | --- | --- |
| R1-01 | s1 | Done: Step one | none | b1.ts |
| R1-01 | s2 | Step two | s1 | b2.ts |
| R1-01 | s3 | Step three | s2 | b3.ts |
`;
    const state = buildPlanState(md);
    assert.deepEqual(state.problems, []);
    assert.equal(state.summary.ready, 1);
    assert.equal(state.summary.waiting, 1);
    assert.equal(state.summary.goals.ready, 1);
    assert.equal(state.summary.tasks.total, 3);
    assert.equal(state.summary.tasks.done, 1);
    assert.equal(state.summary.tasks.ready, 1);
    assert.equal(state.summary.tasks.waiting, 1);
    const r101 = state.nodes.find((n) => n.id === "R1-01")!;
    assert.equal(r101.ready, true);
    assert.equal(r101.subnodes.find((s) => s.id === "s2")!.ready, true);
    assert.equal(r101.subnodes.find((s) => s.id === "s3")!.ready, false);

    // Sub-nodes inside an unactionable waiting parent stay counted as tasks.waiting, not tasks.ready.
    const futureMd = md + `| R1-02 | f1 | Future root task | none | c1.ts |\n`;
    const futureState = buildPlanState(futureMd);
    assert.deepEqual(futureState.problems, []);
    assert.equal(futureState.summary.tasks.total, 4);
    assert.equal(futureState.summary.tasks.ready, 1);
    assert.equal(futureState.summary.tasks.waiting, 2);
  });
});

describe("DAG and sub-DAG validation rules", () => {
  it("reports duplicate rings, duplicate IDs, unknown needs, and self-needs", () => {
    const md = `# Test
## Rings
| Ring | Title |
| --- | --- |
| R0 | Base |
| R0 | Base Dup |

## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | Done: First | S | no | none | a.ts |
| 0 | R0-01 | Dup | S | no | none | b.ts |
| 1 | R0-02 | Self and missing | S | no | R0-02, R9-99 | c.ts |
`;
    const s = buildPlanState(md);
    assert.ok(s.problems.some((p) => p.includes("DUPLICATE RING: R0")));
    assert.ok(s.problems.some((p) => p.includes("DUPLICATE ID: R0-01")));
    assert.ok(s.problems.some((p) => p.includes("SELF NEED: R0-02 -> R0-02")));
    assert.ok(s.problems.some((p) => p.includes("UNKNOWN NEED: R0-02 needs unknown id R9-99")));
  });

  it("reports macro cycles", () => {
    const md = `# Cycle
## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | A | S | no | R0-02 | a.ts |
| 1 | R0-02 | B | S | no | R0-01 | b.ts |
`;
    const s = buildPlanState(md);
    assert.ok(s.problems.some((p) => p.startsWith("CYCLE OF NEEDS:")));
  });

  it("reports redundant edges, level mismatches, and Done/Verified ordering violations", () => {
    const md = `# Rules
## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | Active [w1]: Root | S | no | none | a.ts |
| 1 | R0-02 | Done: Premature done | S | no | R0-01 | b.ts |
| 5 | R0-03 | Verified: Redundant and wrong level | S | no | R0-01, R0-02 | c.ts |
`;
    const s = buildPlanState(md);
    assert.ok(s.problems.some((p) => p.includes("REDUNDANT NEED: R0-03 needs R0-01")));
    assert.ok(s.problems.some((p) => p.includes("LEVEL MISMATCH: R0-03 has level 5, expected 2")));
    assert.ok(s.problems.some((p) => p.includes("DONE BEFORE NEED: R0-02 is Done but R0-01 is not Done")));
    assert.ok(s.problems.some((p) => p.includes("VERIFIED BEFORE NEED: R0-03 is Verified but R0-01 is active")));
  });

  it("reports ring-skipping macro edges and validates funneled transitively reduced graphs cleanly", () => {
    const skippingMd = `# Ring Skip Test
## Rings
| Ring | Title |
| --- | --- |
| R0 | Core |
| R1 | Middle |
| R2 | Outer |

## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | Done: Base | S | no | none | a.ts |
| 1 | R0-audit | R0 audit | S | no | R0-01 | a.ts |
| 1 | R1-01 | R1 core | S | no | R0-01 | b.ts |
| 2 | R1-02 | R1 closing | S | no | R1-01 | b.ts |
| 3 | R2-01 | R2 entry skipping R1 | S | no | R1-02, R0-audit | c.ts |
`;
    const bad = buildPlanState(skippingMd);
    assert.ok(
      bad.problems.some((p) =>
        p.includes(
          "RING-SKIPPING NEED: R2-01 (R2) needs R0-audit (R0), skipping intermediate ring(s); funnel R0-audit into an upper-bound task in R1 and simplify transitive edges",
        ),
      ),
    );

    // After funneling R0-audit -> R1-02 without removing R0-audit -> R2-01,
    // both ring-skipping and redundant transitive edges are flagged.
    const unsimplifiedMd = skippingMd.replace(
      "| 2 | R1-02 | R1 closing | S | no | R1-01 | b.ts |",
      "| 2 | R1-02 | R1 closing | S | no | R1-01, R0-audit | b.ts |",
    );
    const mid = buildPlanState(unsimplifiedMd);
    assert.ok(mid.problems.some((p) => p.includes("RING-SKIPPING NEED: R2-01 (R2) needs R0-audit (R0)")));
    assert.ok(mid.problems.some((p) => p.includes("REDUNDANT NEED: R2-01 needs R0-audit")));

    // After iterative transitive reduction removes the implied direct edge R0-audit -> R2-01,
    // the graph stabilizes with zero problems.
    const simplifiedMd = unsimplifiedMd.replace(
      "| 3 | R2-01 | R2 entry skipping R1 | S | no | R1-02, R0-audit | c.ts |",
      "| 3 | R2-01 | R2 entry | S | no | R1-02 | c.ts |",
    );
    const clean = buildPlanState(simplifiedMd);
    assert.deepEqual(clean.problems, []);
  });

  it("reports sub-DAG unknown parent, duplicate ID, unknown need, self-loop, cycle, redundant edge, and parent consistency", () => {
    const md = `# SubDAG Checks
## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | R0-01 | Done: Parent Done | S | no | none | a.ts |
| 1 | R0-02 | Verified: Parent Verified | S | no | R0-01 | b.ts |
| 2 | R0-03 | Active [w1]: Parent Active | S | no | R0-02 | c.ts |

## Module sub-DAGs
| Parent | Id | Title | Needs | Files |
| --- | --- | --- | --- | --- |
| NOPE | x | Orphan | none | x.ts |
| R0-01 | m1 | Active [w1]: Still active | none | m1.ts |
| R0-01 | m1 | Done: Dup | none | m1.ts |
| R0-02 | v1 | Active [w1]: Incomplete in verified | none | v1.ts |
| R0-02 | v2 | Verified: Verified before need | v1 | v2.ts |
| R0-03 | s1 | Self and unknown | s1, ghost | s1.ts |
| R0-03 | c1 | Cycle A | c2 | c1.ts |
| R0-03 | c2 | Cycle B | c1 | c2.ts |
| R0-03 | r1 | Active [w1]: Base | none | r1.ts |
| R0-03 | r2 | Done: Premature done | r1 | r2.ts |
| R0-03 | r3 | Redundant | r1, r2 | r3.ts |
`;
    const s = buildPlanState(md);
    assert.ok(s.problems.some((p) => p.includes("SUBDAG UNKNOWN PARENT: NOPE/x")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG DUPLICATE ID: R0-01/m1")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG INCOMPLETE IN DONE PARENT (R0-01)")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG INCOMPLETE IN VERIFIED PARENT (R0-02)")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG VERIFIED BEFORE NEED (R0-02): v2")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG CYCLE (R0-03): s1 -> s1")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG UNKNOWN NEED (R0-03): s1 needs unknown sub-node ghost")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG (R0-03) CYCLE OF NEEDS:")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG DONE BEFORE NEED (R0-03): r2 is Done but r1 is not Done")));
    assert.ok(s.problems.some((p) => p.includes("SUBDAG (R0-03) REDUNDANT NEED: r3 needs r1")));
  });

  it("parses tables with escaped pipes in titles cleanly", () => {
    const md = `# Escaped
## Items by level
| Lvl | Id | Title | Size | Hard? | Needs | Files |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | P1-01 | Done: Core \\| Kernel | M | yes | none | src/a.ts, src/b.ts |

## Module sub-DAGs
| Parent | Id | Title | Needs | Files |
| --- | --- | --- | --- | --- |
| P1-01 | sub1 | Done: Left \\| Right | none | src/a.ts |
`;
    const rows = parsePlan(md);
    assert.equal(rows[0].title, "Done: Core | Kernel");
    assert.equal(rows[0].hard, true);
    assert.deepEqual(rows[0].files, ["src/a.ts", "src/b.ts"]);
    const subs = parseSubPlan(md);
    assert.equal(subs[0].title, "Done: Left | Right");
  });
});

describe("browser client syntax check", () => {
  it("strips TypeScript types from src/client.ts into valid JavaScript", () => {
    const ts = readFileSync(join(root, "src/client.ts"), "utf8");
    const js = stripTypeScriptTypes(ts);
    assert.ok(js.length > 5000);
    // The page loads client.js as an ES module; check it without executing browser APIs.
    execFileSync(process.execPath, ["--input-type=module", "--check"], { input: js });
  });
});
