import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_DAG_EDGES,
  MAX_DAG_NODES,
  MAX_EVENTS_PER_ATTEMPT,
  validateCausalDagSpec,
  verifyCausalDag,
  type CausalDagEvent,
  type CausalDagSpec,
} from "../../packages/shared/causal-dag.ts";
import * as sharedBarrel from "../../packages/shared/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\r\n]*/g, "");
}

function extractRelativeSpecifiers(source: string): string[] {
  const cleaned = stripComments(source);
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function resolveImportTarget(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    path.join(base, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectStaticClosure(entryFiles: readonly string[]): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [...entryFiles];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    if (visited.has(current)) continue;
    visited.add(current);
    const content = fs.readFileSync(current, "utf8");
    for (const specifier of extractRelativeSpecifiers(content)) {
      const target = resolveImportTarget(current, specifier);
      if (target && !visited.has(target)) {
        queue.push(target);
      }
    }
  }
  return visited;
}

describe("DG-01: Kahn cycle detection applies strictly to strict_before edges", () => {
  it.each<{
    name: string;
    spec: CausalDagSpec;
    valid: boolean;
    expectedOrder?: string[] | null;
    errorCode?: string;
  }>([
    {
      name: "linear strict_before chain is valid",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }, { id: "node-c" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-b", to: "node-c", kind: "strict_before" as const },
        ],
      },
      valid: true,
      expectedOrder: ["node-a", "node-b", "node-c"],
    },
    {
      name: "diamond strict_before graph is valid",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }, { id: "node-c" }, { id: "node-d" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-a", to: "node-c", kind: "strict_before" as const },
          { from: "node-b", to: "node-d", kind: "strict_before" as const },
          { from: "node-c", to: "node-d", kind: "strict_before" as const },
        ],
      },
      valid: true,
      expectedOrder: null,
    },
    {
      name: "2-node strict_before cycle is rejected",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-b", to: "node-a", kind: "strict_before" as const },
        ],
      },
      valid: false,
      errorCode: "strict_before_cycle",
    },
    {
      name: "3-node disconnected strict_before cycle is rejected",
      spec: {
        nodes: [{ id: "root" }, { id: "node-a" }, { id: "node-b" }, { id: "node-c" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-b", to: "node-c", kind: "strict_before" as const },
          { from: "node-c", to: "node-a", kind: "strict_before" as const },
        ],
      },
      valid: false,
      errorCode: "strict_before_cycle",
    },
  ])("$name", ({ spec, valid, expectedOrder, errorCode }) => {
    const result = validateCausalDagSpec(spec);
    expect(result.valid).toBe(valid);
    if (valid) {
      expect(result.errors).toEqual([]);
      expect(result.topologicalOrder).not.toBeNull();
      if (expectedOrder) {
        expect(result.topologicalOrder).toEqual(expectedOrder);
      } else {
        expect(result.topologicalOrder!.indexOf("node-a")).toBeLessThan(result.topologicalOrder!.indexOf("node-b"));
        expect(result.topologicalOrder!.indexOf("node-a")).toBeLessThan(result.topologicalOrder!.indexOf("node-c"));
        expect(result.topologicalOrder!.indexOf("node-b")).toBeLessThan(result.topologicalOrder!.indexOf("node-d"));
        expect(result.topologicalOrder!.indexOf("node-c")).toBeLessThan(result.topologicalOrder!.indexOf("node-d"));
      }
    } else {
      expect(result.topologicalOrder).toBeNull();
      expect(result.errors.map((err) => err.code)).toContain(errorCode);
      expect(result.errors.map((err) => err.code)).not.toContain("mixed_scc_strict_cycle");
    }
  });
});

describe("DG-02: mutex independence and required + mutex conflicts", () => {
  it.each<{ name: string; spec: CausalDagSpec; valid: boolean; errorCode?: string }>([
    {
      name: "mutex between two optional nodes is valid and excluded from topo sort",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [{ from: "node-a", to: "node-b", kind: "mutex" as const }],
      },
      valid: true,
    },
    {
      name: "mutex with one required node is valid",
      spec: {
        nodes: [{ id: "node-a", required: true }, { id: "node-b" }],
        edges: [{ from: "node-a", to: "node-b", kind: "mutex" as const }],
      },
      valid: true,
    },
    {
      name: "mutex between two required nodes is rejected as required_mutex_conflict",
      spec: {
        nodes: [
          { id: "node-a", required: true },
          { id: "node-b", required: true },
        ],
        edges: [{ from: "node-a", to: "node-b", kind: "mutex" as const }],
      },
      valid: false,
      errorCode: "required_mutex_conflict",
    },
  ])("$name", ({ spec, valid, errorCode }) => {
    const result = validateCausalDagSpec(spec);
    expect(result.valid).toBe(valid);
    if (valid) {
      expect(result.topologicalOrder).toEqual(["node-a", "node-b"]);
    } else {
      expect(result.errors.map((err) => err.code)).toContain(errorCode);
      expect(result.errors.map((err) => err.code)).not.toContain("strict_before_cycle");
    }
  });
});

describe("DG-03: mixed SCC contradiction rejection vs pure before_or_same equality cycles", () => {
  it.each([
    {
      name: "rejects a < b <= a contradiction",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-b", to: "node-a", kind: "before_or_same" as const },
        ],
      },
      valid: false,
    },
    {
      name: "rejects 3-node a < b <= c <= a contradiction",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }, { id: "node-c" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-b", to: "node-c", kind: "before_or_same" as const },
          { from: "node-c", to: "node-a", kind: "before_or_same" as const },
        ],
      },
      valid: false,
    },
    {
      name: "allows pure 2-node before_or_same cycle",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "before_or_same" as const },
          { from: "node-b", to: "node-a", kind: "before_or_same" as const },
        ],
      },
      valid: true,
    },
    {
      name: "allows pure 3-node before_or_same cycle",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }, { id: "node-c" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "before_or_same" as const },
          { from: "node-b", to: "node-c", kind: "before_or_same" as const },
          { from: "node-c", to: "node-a", kind: "before_or_same" as const },
        ],
      },
      valid: true,
    },
  ])("$name", ({ spec, valid }) => {
    const result = validateCausalDagSpec(spec);
    expect(result.valid).toBe(valid);
    if (!valid) {
      expect(result.errors.map((err) => err.code)).toContain("mixed_scc_strict_cycle");
      expect(result.topologicalOrder).toBeNull();
    } else {
      expect(result.topologicalOrder).not.toBeNull();
    }
  });

  it("verifies pure before_or_same equal-time cycle succeeds only when timestamps match", () => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "node-a" }, { id: "node-b" }],
      edges: [
        { from: "node-a", to: "node-b", kind: "before_or_same" },
        { from: "node-b", to: "node-a", kind: "before_or_same" },
      ],
    };
    const equalTime = verifyCausalDag(spec, [
      { attemptId: "attempt-1", nodeId: "node-a", seq: 10 },
      { attemptId: "attempt-1", nodeId: "node-b", seq: 10 },
    ]);
    expect(equalTime.valid).toBe(true);

    const unequalTime = verifyCausalDag(spec, [
      { attemptId: "attempt-1", nodeId: "node-a", seq: 10 },
      { attemptId: "attempt-1", nodeId: "node-b", seq: 11 },
    ]);
    expect(unequalTime.valid).toBe(false);
    expect(unequalTime.violations.map((v) => v.code)).toContain("before_or_same_violation");
  });
});

describe("DG-04: structural validation rejects self-loops, duplicates, unknown nodes, and unsafe keys", () => {
  it.each([
    {
      name: "self-loop on strict_before",
      spec: {
        nodes: [{ id: "node-a" }],
        edges: [{ from: "node-a", to: "node-a", kind: "strict_before" as const }],
      },
      code: "self_loop",
    },
    {
      name: "self-loop on before_or_same",
      spec: {
        nodes: [{ id: "node-a" }],
        edges: [{ from: "node-a", to: "node-a", kind: "before_or_same" as const }],
      },
      code: "self_loop",
    },
    {
      name: "self-loop on mutex",
      spec: {
        nodes: [{ id: "node-a" }],
        edges: [{ from: "node-a", to: "node-a", kind: "mutex" as const }],
      },
      code: "self_loop",
    },
    {
      name: "duplicate directed strict_before edge",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
          { from: "node-a", to: "node-b", kind: "strict_before" as const },
        ],
      },
      code: "duplicate_edge",
    },
    {
      name: "duplicate unordered mutex edge",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          { from: "node-a", to: "node-b", kind: "mutex" as const },
          { from: "node-b", to: "node-a", kind: "mutex" as const },
        ],
      },
      code: "duplicate_edge",
    },
    {
      name: "duplicate node id",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-a" }],
        edges: [],
      },
      code: "duplicate_node",
    },
    {
      name: "unknown endpoint node",
      spec: {
        nodes: [{ id: "node-a" }],
        edges: [{ from: "node-a", to: "missing-node", kind: "strict_before" as const }],
      },
      code: "unknown_node",
    },
    {
      name: "mutex edge with repetition policy",
      spec: {
        nodes: [{ id: "node-a" }, { id: "node-b" }],
        edges: [
          {
            from: "node-a",
            to: "node-b",
            kind: "mutex" as const,
            repetition: "first_before_first" as const,
          },
        ],
      },
      code: "invalid_edge",
    },
  ])("$name", ({ spec, code }) => {
    const result = validateCausalDagSpec(spec);
    expect(result.valid).toBe(false);
    expect(result.errors.map((err) => err.code)).toContain(code);
  });

  it("handles prototype-related node and attempt identifiers safely", () => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "__proto__" }, { id: "constructor" }, { id: "toString" }],
      edges: [
        { from: "__proto__", to: "constructor", kind: "strict_before" },
        { from: "constructor", to: "toString", kind: "strict_before" },
      ],
    };
    const res = verifyCausalDag(spec, [
      { attemptId: "__proto__", nodeId: "__proto__", seq: 1 },
      { attemptId: "__proto__", nodeId: "constructor", seq: 2 },
      { attemptId: "__proto__", nodeId: "toString", seq: 3 },
    ]);
    expect(res.valid).toBe(true);
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.attemptId).toBe("__proto__");
  });
});

describe("DG-05: strict attemptId isolation prevents cross-attempt edge leakage", () => {
  it("evaluates strict_before, before_or_same, each_before_next, mutex, and required per attempt", () => {
    const spec: CausalDagSpec = {
      nodes: [
        { id: "node-start", required: true },
        { id: "node-mid" },
        { id: "node-alt" },
        { id: "node-end" },
      ],
      edges: [
        { from: "node-start", to: "node-end", kind: "strict_before", repetition: "each_before_next" },
        { from: "node-start", to: "node-mid", kind: "before_or_same" },
        { from: "node-mid", to: "node-alt", kind: "mutex" },
      ],
    };
    const events: CausalDagEvent[] = [
      // attempt-1 satisfies all edges even though attempt-2 emits events at overlapping seqs.
      { attemptId: "attempt-1", nodeId: "node-start", seq: 1 },
      { attemptId: "attempt-1", nodeId: "node-mid", seq: 1 },
      { attemptId: "attempt-1", nodeId: "node-end", seq: 5 },
      // attempt-2 has node-alt (mutex with node-mid in attempt-1) and valid order on its own.
      { attemptId: "attempt-2", nodeId: "node-start", seq: 10 },
      { attemptId: "attempt-2", nodeId: "node-alt", seq: 11 },
      { attemptId: "attempt-2", nodeId: "node-end", seq: 12 },
    ];
    const ok = verifyCausalDag(spec, events);
    expect(ok.valid).toBe(true);
    expect(ok.attempts.map((a) => [a.attemptId, a.valid])).toEqual([
      ["attempt-1", true],
      ["attempt-2", true],
    ]);

    // attempt-3 lacks node-start even though attempt-1 had it earlier.
    const crossLeak = verifyCausalDag(spec, [
      ...events,
      { attemptId: "attempt-3", nodeId: "node-end", seq: 20 },
    ]);
    expect(crossLeak.valid).toBe(false);
    const attempt3 = crossLeak.attempts.find((a) => a.attemptId === "attempt-3");
    expect(attempt3?.valid).toBe(false);
    expect(attempt3?.violations.map((v) => v.code)).toContain("missing_required_node");
    expect(attempt3?.violations.map((v) => v.code)).toContain("strict_before_violation");
  });
});

describe("DG-06: hard limits for nodes, edges, and events per attempt", () => {
  it("accepts exactly MAX_DAG_NODES and rejects MAX_DAG_NODES + 1", () => {
    const atLimit = Array.from({ length: MAX_DAG_NODES }, (_, i) => ({ id: `n-${i}` }));
    expect(validateCausalDagSpec({ nodes: atLimit, edges: [] }).valid).toBe(true);

    const overLimit = [...atLimit, { id: `n-${MAX_DAG_NODES}` }];
    const overRes = validateCausalDagSpec({ nodes: overLimit, edges: [] });
    expect(overRes.valid).toBe(false);
    expect(overRes.errors.map((err) => err.code)).toContain("max_nodes_exceeded");
  });

  it("accepts exactly MAX_DAG_EDGES and rejects MAX_DAG_EDGES + 1", () => {
    const nodes = Array.from({ length: 40 }, (_, i) => ({ id: `n-${i}` }));
    const edges = [];
    for (let i = 0; i < nodes.length && edges.length < MAX_DAG_EDGES + 1; i += 1) {
      for (let j = i + 1; j < nodes.length && edges.length < MAX_DAG_EDGES + 1; j += 1) {
        edges.push({ from: `n-${i}`, to: `n-${j}`, kind: "strict_before" as const });
      }
    }
    expect(validateCausalDagSpec({ nodes, edges: edges.slice(0, MAX_DAG_EDGES) }).valid).toBe(true);

    const overRes = validateCausalDagSpec({ nodes, edges });
    expect(overRes.valid).toBe(false);
    expect(overRes.errors.map((err) => err.code)).toContain("max_edges_exceeded");
  });

  it("enforces MAX_EVENTS_PER_ATTEMPT independently per attempt", () => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "node-a" }],
      edges: [],
    };
    const exactEvents: CausalDagEvent[] = Array.from({ length: MAX_EVENTS_PER_ATTEMPT }, (_, i) => ({
      attemptId: "attempt-exact",
      nodeId: "node-a",
      seq: i,
    }));
    const exactRes = verifyCausalDag(spec, exactEvents);
    expect(exactRes.valid).toBe(true);
    expect(exactRes.attempts[0]?.eventCount).toBe(MAX_EVENTS_PER_ATTEMPT);

    const overEvents = [
      ...exactEvents,
      { attemptId: "attempt-exact", nodeId: "node-a", seq: MAX_EVENTS_PER_ATTEMPT },
    ];
    const overRes = verifyCausalDag(spec, overEvents);
    expect(overRes.valid).toBe(false);
    expect(overRes.violations.map((v) => v.code)).toContain("max_events_per_attempt_exceeded");

    // Two separate attempts each below the limit (120,000 combined) must pass.
    const splitEvents: CausalDagEvent[] = Array.from({ length: 60_000 }, (_, i) => ({
      attemptId: "attempt-a",
      nodeId: "node-a",
      seq: i,
    })).concat(
      Array.from({ length: 60_000 }, (_, i) => ({
        attemptId: "attempt-b",
        nodeId: "node-a",
        seq: i,
      })),
    );
    const splitRes = verifyCausalDag(spec, splitEvents);
    expect(splitRes.valid).toBe(true);
    expect(splitRes.attempts).toHaveLength(2);
  });
});

describe("DG-07: repetition policies, before_or_same fallbacks, and instantaneous/interval mutex", () => {
  it.each([
    {
      name: "first_before_first passes when first(u) < first(v) even if later u follows v",
      policy: "first_before_first" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "v", seq: 2 },
        { attemptId: "a1", nodeId: "u", seq: 5 },
      ],
      valid: true,
    },
    {
      name: "first_before_first fails on equality for strict_before",
      policy: "first_before_first" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "u", seq: 2 },
        { attemptId: "a1", nodeId: "v", seq: 2 },
      ],
      valid: false,
    },
    {
      name: "all_before_first passes when last(u) < first(v)",
      policy: "all_before_first" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "u", seq: 3 },
        { attemptId: "a1", nodeId: "v", seq: 4 },
      ],
      valid: true,
    },
    {
      name: "all_before_first fails when a later u follows first(v)",
      policy: "all_before_first" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "v", seq: 2 },
        { attemptId: "a1", nodeId: "u", seq: 3 },
      ],
      valid: false,
    },
    {
      name: "each_before_next pairs unsorted seq events greedily and allows extra u",
      policy: "each_before_next" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "v", seq: 10 },
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "u", seq: 5 },
        { attemptId: "a1", nodeId: "u", seq: 8 },
        { attemptId: "a1", nodeId: "v", seq: 6 },
      ],
      valid: true,
    },
    {
      name: "each_before_next fails when v outnumbers u",
      policy: "each_before_next" as const,
      kind: "strict_before" as const,
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "v", seq: 2 },
        { attemptId: "a1", nodeId: "v", seq: 3 },
      ],
      valid: false,
    },
    {
      name: "each_before_next fails when u is absent and v is present",
      policy: "each_before_next" as const,
      kind: "strict_before" as const,
      events: [{ attemptId: "a1", nodeId: "v", seq: 2 }],
      valid: false,
    },
    {
      name: "before_or_same falls back to array index order when seq is omitted",
      policy: "first_before_first" as const,
      kind: "before_or_same" as const,
      events: [
        { attemptId: "a1", nodeId: "u" },
        { attemptId: "a1", nodeId: "v" },
      ],
      valid: true,
    },
    {
      name: "before_or_same fails on reversed array index order when seq is omitted",
      policy: "first_before_first" as const,
      kind: "before_or_same" as const,
      events: [
        { attemptId: "a1", nodeId: "v" },
        { attemptId: "a1", nodeId: "u" },
      ],
      valid: false,
    },
    {
      name: "before_or_same allows equal seq regardless of array order",
      policy: "first_before_first" as const,
      kind: "before_or_same" as const,
      events: [
        { attemptId: "a1", nodeId: "v", seq: 7 },
        { attemptId: "a1", nodeId: "u", seq: 7 },
      ],
      valid: true,
    },
  ])("$name", ({ policy, kind, events, valid }) => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "u" }, { id: "v" }],
      edges: [{ from: "u", to: "v", kind, repetition: policy }],
    };
    expect(verifyCausalDag(spec, events).valid).toBe(valid);
  });

  it("rejects mixed seq presence inside the same attempt", () => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "u" }, { id: "v" }],
      edges: [{ from: "u", to: "v", kind: "before_or_same" }],
    };
    const res = verifyCausalDag(spec, [
      { attemptId: "a1", nodeId: "u", seq: 1 },
      { attemptId: "a1", nodeId: "v" },
    ]);
    expect(res.valid).toBe(false);
    expect(res.violations.map((v) => v.code)).toContain("mixed_seq_presence");
  });

  it.each<{ name: string; events: CausalDagEvent[]; valid: boolean; code?: string }>([
    {
      name: "instantaneous mutex rejects coexistence",
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1 },
        { attemptId: "a1", nodeId: "v", seq: 10 },
      ],
      valid: false,
    },
    {
      name: "instantaneous mutex allows sole node",
      events: [{ attemptId: "a1", nodeId: "u", seq: 1 }],
      valid: true,
    },
    {
      name: "interval mutex allows disjoint intervals",
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1, endSeq: 3 },
        { attemptId: "a1", nodeId: "v", seq: 4, endSeq: 6 },
        { attemptId: "a1", nodeId: "u", seq: 7, endSeq: 9 },
      ],
      valid: true,
    },
    {
      name: "interval mutex rejects touching closed endpoints",
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1, endSeq: 4 },
        { attemptId: "a1", nodeId: "v", seq: 4, endSeq: 6 },
      ],
      valid: false,
    },
    {
      name: "interval mutex rejects nested overlap",
      events: [
        { attemptId: "a1", nodeId: "u", seq: 1, endSeq: 10 },
        { attemptId: "a1", nodeId: "v", seq: 3, endSeq: 5 },
      ],
      valid: false,
    },
    {
      name: "interval mutex rejects endSeq earlier than seq",
      events: [{ attemptId: "a1", nodeId: "u", seq: 5, endSeq: 2 }],
      valid: false,
      code: "invalid_event",
    },
  ])("$name", ({ events, valid, code }) => {
    const spec: CausalDagSpec = {
      nodes: [{ id: "u" }, { id: "v" }],
      edges: [{ from: "u", to: "v", kind: "mutex" }],
    };
    const res = verifyCausalDag(spec, events);
    expect(res.valid).toBe(valid);
    if (!valid) {
      expect(res.violations.map((v) => v.code)).toContain(code ?? "mutex_violation");
    }
  });
});

describe("DG-08: Worker static import closure exclusion and shared barrel exports", () => {
  it("excludes causal-dag.ts, routing-benchmark.ts, index.ts, core, and compare from Worker static closure", () => {
    const cloudDir = path.join(REPO_ROOT, "cloud/src");
    const cloudEntries = fs
      .readdirSync(cloudDir)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => path.join(cloudDir, name));

    const upstreamSharedClosureEntries = [
      "contracts.ts",
      "default-policy.ts",
      "execution-trace.ts",
      "local-usage.ts",
      "managed-routing.ts",
      "policy-eval.ts",
      "policy-schema.ts",
      "quota-pacing.ts",
      "route-scoring.ts",
      "signals.ts",
      "wire.ts",
    ].map((name) => path.join(REPO_ROOT, "packages/shared", name));

    const closure = collectStaticClosure([...cloudEntries, ...upstreamSharedClosureEntries]);
    const relativeClosure = [...closure]
      .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join("/"))
      .sort();

    expect(relativeClosure).not.toContain("packages/shared/causal-dag.ts");
    expect(relativeClosure).not.toContain("packages/shared/routing-benchmark.ts");
    expect(relativeClosure).not.toContain("packages/shared/index.ts");
    expect(relativeClosure.filter((p) => p.startsWith("packages/core/"))).toEqual([]);
    expect(relativeClosure.filter((p) => p.startsWith("packages/compare/"))).toEqual([]);
  });

  it("re-exports causal DAG APIs and constants from packages/shared/index.ts", () => {
    expect(sharedBarrel.MAX_DAG_NODES).toBe(MAX_DAG_NODES);
    expect(sharedBarrel.MAX_DAG_EDGES).toBe(MAX_DAG_EDGES);
    expect(sharedBarrel.MAX_EVENTS_PER_ATTEMPT).toBe(MAX_EVENTS_PER_ATTEMPT);
    expect(sharedBarrel.validateCausalDagSpec).toBe(validateCausalDagSpec);
    expect(sharedBarrel.verifyCausalDag).toBe(verifyCausalDag);
  });
});
