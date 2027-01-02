export const MAX_DAG_NODES = 128;
export const MAX_DAG_EDGES = 512;
export const MAX_EVENTS_PER_ATTEMPT = 100_000;

export const CAUSAL_DAG_EDGE_KINDS = ["strict_before", "before_or_same", "mutex"] as const;
export type CausalDagEdgeKind = (typeof CAUSAL_DAG_EDGE_KINDS)[number];

export const CAUSAL_DAG_REPETITION_POLICIES = [
  "first_before_first",
  "all_before_first",
  "each_before_next",
] as const;
export type CausalDagRepetitionPolicy = (typeof CAUSAL_DAG_REPETITION_POLICIES)[number];

export interface CausalDagNode {
  id: string;
  required?: boolean;
  label?: string;
}

export interface CausalDagEdge {
  from: string;
  to: string;
  kind: CausalDagEdgeKind;
  repetition?: CausalDagRepetitionPolicy;
}

export interface CausalDagSpec {
  nodes: readonly CausalDagNode[];
  edges: readonly CausalDagEdge[];
}

export type CausalDagSpecErrorCode =
  | "invalid_spec"
  | "max_nodes_exceeded"
  | "max_edges_exceeded"
  | "invalid_node"
  | "duplicate_node"
  | "invalid_edge"
  | "unknown_node"
  | "self_loop"
  | "duplicate_edge"
  | "strict_before_cycle"
  | "mixed_scc_strict_cycle"
  | "required_mutex_conflict";

export interface CausalDagSpecError {
  code: CausalDagSpecErrorCode;
  message: string;
  nodeId?: string;
  from?: string;
  to?: string;
  edgeIndex?: number;
  edgeKind?: CausalDagEdgeKind;
  nodes?: string[];
}

export interface CausalDagSpecValidationResult {
  valid: boolean;
  errors: CausalDagSpecError[];
  topologicalOrder: string[] | null;
  sccComponents: string[][];
}

export interface CausalDagEvent {
  attemptId: string;
  nodeId: string;
  seq?: number;
  endSeq?: number;
}

export type CausalDagViolationCode =
  | "invalid_spec"
  | "invalid_event"
  | "mixed_seq_presence"
  | "unknown_event_node"
  | "max_events_per_attempt_exceeded"
  | "missing_required_node"
  | "strict_before_violation"
  | "before_or_same_violation"
  | "mutex_violation";

export interface CausalDagViolation {
  code: CausalDagViolationCode;
  attemptId: string | null;
  message: string;
  nodeId?: string;
  from?: string;
  to?: string;
  edgeKind?: CausalDagEdgeKind;
  repetition?: CausalDagRepetitionPolicy;
  eventIndex?: number;
  eventCount?: number;
  limit?: number;
  specErrorCode?: CausalDagSpecErrorCode;
}

export interface CausalDagAttemptResult {
  attemptId: string;
  valid: boolean;
  eventCount: number;
  violations: CausalDagViolation[];
}

export interface VerifyCausalDagOptions {
  rejectUnknownEventNodes?: boolean;
  expectedAttemptIds?: readonly string[];
}

export interface CausalDagVerificationResult {
  valid: boolean;
  specValidation: CausalDagSpecValidationResult;
  attempts: CausalDagAttemptResult[];
  violations: CausalDagViolation[];
}

const VALID_EDGE_KINDS = new Set<string>(CAUSAL_DAG_EDGE_KINDS);
const VALID_REPETITION_POLICIES = new Set<string>(CAUSAL_DAG_REPETITION_POLICIES);

interface ParsedSpecContext {
  nodeMap: Map<string, CausalDagNode>;
  nodeOrder: string[];
  validEdges: CausalDagEdge[];
  strictEdges: CausalDagEdge[];
  orderEdges: CausalDagEdge[];
  errors: CausalDagSpecError[];
}

interface StoredEvent {
  index: number;
  nodeId: string;
  seq: number | undefined;
  endSeq: number | undefined;
}

interface NormalizedEvent {
  index: number;
  pos: number;
  end: number | null;
}

interface AttemptBucket {
  attemptId: string;
  count: number;
  overflowed: boolean;
  hasSeq: boolean;
  hasNoSeq: boolean;
  hasMixedSeq: boolean;
  events: StoredEvent[];
  violations: CausalDagViolation[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function canonicalEdgeKey(edge: CausalDagEdge): string {
  if (edge.kind === "mutex") {
    const pair = edge.from < edge.to ? [edge.from, edge.to] : [edge.to, edge.from];
    return JSON.stringify(["mutex", pair[0], pair[1]]);
  }
  return JSON.stringify([edge.kind, edge.from, edge.to]);
}

function addAdjacency(graph: Map<string, string[]>, from: string, to: string): void {
  const list = graph.get(from);
  if (list) {
    list.push(to);
  }
}

function initAdjacency(nodeOrder: readonly string[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const id of nodeOrder) {
    graph.set(id, []);
  }
  return graph;
}

function parseNodes(nodes: readonly CausalDagNode[], errors: CausalDagSpecError[]): {
  nodeMap: Map<string, CausalDagNode>;
  nodeOrder: string[];
} {
  const nodeMap = new Map<string, CausalDagNode>();
  const nodeOrder: string[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    if (!Object.hasOwn(nodes, i) || !isPlainRecord(nodes[i])) {
      errors.push({ code: "invalid_node", message: `Invalid node entry at index ${i}.` });
      continue;
    }
    const raw = nodes[i] as unknown as Record<string, unknown>;
    if (!isNonEmptyString(raw.id)) {
      errors.push({ code: "invalid_node", message: `Node at index ${i} must have a non-empty id.` });
      continue;
    }
    if (raw.required !== undefined && typeof raw.required !== "boolean") {
      errors.push({
        code: "invalid_node",
        nodeId: raw.id,
        message: `Node "${raw.id}" field "required" must be a boolean.`,
      });
      continue;
    }
    if (raw.label !== undefined && typeof raw.label !== "string") {
      errors.push({
        code: "invalid_node",
        nodeId: raw.id,
        message: `Node "${raw.id}" field "label" must be a string.`,
      });
      continue;
    }
    if (nodeMap.has(raw.id)) {
      errors.push({
        code: "duplicate_node",
        nodeId: raw.id,
        message: `Duplicate node id "${raw.id}".`,
      });
      continue;
    }
    const node: CausalDagNode = { id: raw.id };
    if (raw.required !== undefined) node.required = raw.required;
    if (raw.label !== undefined) node.label = raw.label;
    nodeMap.set(node.id, node);
    nodeOrder.push(node.id);
  }

  return { nodeMap, nodeOrder };
}

function validateEdgeShape(rawEdge: unknown, index: number, errors: CausalDagSpecError[]): CausalDagEdge | null {
  if (!isPlainRecord(rawEdge)) {
    errors.push({ code: "invalid_edge", edgeIndex: index, message: `Invalid edge entry at index ${index}.` });
    return null;
  }
  const from = rawEdge.from;
  const to = rawEdge.to;
  const kind = rawEdge.kind;
  const repetition = rawEdge.repetition;

  if (!isNonEmptyString(from) || !isNonEmptyString(to)) {
    errors.push({
      code: "invalid_edge",
      edgeIndex: index,
      message: `Edge at index ${index} must have non-empty "from" and "to" node ids.`,
    });
    return null;
  }
  if (typeof kind !== "string" || !VALID_EDGE_KINDS.has(kind)) {
    errors.push({
      code: "invalid_edge",
      edgeIndex: index,
      from,
      to,
      message: `Edge at index ${index} has invalid kind "${String(kind)}".`,
    });
    return null;
  }
  const edgeKind = kind as CausalDagEdgeKind;
  if (repetition !== undefined) {
    if (edgeKind === "mutex") {
      errors.push({
        code: "invalid_edge",
        edgeIndex: index,
        from,
        to,
        edgeKind,
        message: `Mutex edge "${from}" <-> "${to}" must not specify a repetition policy.`,
      });
      return null;
    }
    if (typeof repetition !== "string" || !VALID_REPETITION_POLICIES.has(repetition)) {
      errors.push({
        code: "invalid_edge",
        edgeIndex: index,
        from,
        to,
        edgeKind,
        message: `Edge at index ${index} has invalid repetition policy "${String(repetition)}".`,
      });
      return null;
    }
  }
  const edge: CausalDagEdge = {
    from,
    to,
    kind: edgeKind,
  };
  if (repetition !== undefined) {
    edge.repetition = repetition as CausalDagRepetitionPolicy;
  }
  return edge;
}

function checkEdgeEndpoints(
  edge: CausalDagEdge,
  index: number,
  nodeMap: Map<string, CausalDagNode>,
  errors: CausalDagSpecError[],
): boolean {
  let ok = true;
  if (!nodeMap.has(edge.from)) {
    errors.push({
      code: "unknown_node",
      edgeIndex: index,
      from: edge.from,
      to: edge.to,
      edgeKind: edge.kind,
      nodeId: edge.from,
      message: `Edge at index ${index} references unknown node "${edge.from}".`,
    });
    ok = false;
  }
  if (!nodeMap.has(edge.to)) {
    errors.push({
      code: "unknown_node",
      edgeIndex: index,
      from: edge.from,
      to: edge.to,
      edgeKind: edge.kind,
      nodeId: edge.to,
      message: `Edge at index ${index} references unknown node "${edge.to}".`,
    });
    ok = false;
  }
  if (!ok) return false;

  if (edge.from === edge.to) {
    errors.push({
      code: "self_loop",
      edgeIndex: index,
      from: edge.from,
      to: edge.to,
      edgeKind: edge.kind,
      nodeId: edge.from,
      message: `Self-loop on node "${edge.from}" is not allowed (${edge.kind}).`,
    });
    return false;
  }
  return true;
}

function parseEdges(
  edges: readonly CausalDagEdge[],
  nodeMap: Map<string, CausalDagNode>,
  errors: CausalDagSpecError[],
): { validEdges: CausalDagEdge[]; strictEdges: CausalDagEdge[]; orderEdges: CausalDagEdge[] } {
  const seenEdges = new Set<string>();
  const validEdges: CausalDagEdge[] = [];
  const strictEdges: CausalDagEdge[] = [];
  const orderEdges: CausalDagEdge[] = [];

  for (let i = 0; i < edges.length; i += 1) {
    if (!Object.hasOwn(edges, i)) {
      errors.push({ code: "invalid_edge", edgeIndex: i, message: `Sparse edge entry at index ${i}.` });
      continue;
    }
    const edge = validateEdgeShape(edges[i], i, errors);
    if (!edge) continue;
    if (!checkEdgeEndpoints(edge, i, nodeMap, errors)) continue;

    const key = canonicalEdgeKey(edge);
    if (seenEdges.has(key)) {
      errors.push({
        code: "duplicate_edge",
        edgeIndex: i,
        from: edge.from,
        to: edge.to,
        edgeKind: edge.kind,
        message: `Duplicate ${edge.kind} edge between "${edge.from}" and "${edge.to}".`,
      });
      continue;
    }
    seenEdges.add(key);

    if (edge.kind === "mutex") {
      const fromRequired = nodeMap.get(edge.from)?.required === true;
      const toRequired = nodeMap.get(edge.to)?.required === true;
      if (fromRequired && toRequired) {
        errors.push({
          code: "required_mutex_conflict",
          edgeIndex: i,
          from: edge.from,
          to: edge.to,
          edgeKind: edge.kind,
          nodes: [edge.from, edge.to],
          message: `Required nodes "${edge.from}" and "${edge.to}" cannot be mutually exclusive.`,
        });
      }
      validEdges.push(edge);
      continue;
    }

    validEdges.push(edge);
    orderEdges.push(edge);
    if (edge.kind === "strict_before") {
      strictEdges.push(edge);
    }
  }

  return { validEdges, strictEdges, orderEdges };
}

function parseSpecContext(spec: CausalDagSpec): ParsedSpecContext | null {
  const errors: CausalDagSpecError[] = [];
  if (!isPlainRecord(spec) || !Array.isArray(spec.nodes) || !Array.isArray(spec.edges)) {
    return null;
  }
  if (spec.nodes.length > MAX_DAG_NODES) {
    errors.push({
      code: "max_nodes_exceeded",
      message: `DAG node count ${spec.nodes.length} exceeds MAX_DAG_NODES (${MAX_DAG_NODES}).`,
    });
  }
  if (spec.edges.length > MAX_DAG_EDGES) {
    errors.push({
      code: "max_edges_exceeded",
      message: `DAG edge count ${spec.edges.length} exceeds MAX_DAG_EDGES (${MAX_DAG_EDGES}).`,
    });
  }
  if (errors.length > 0) {
    return {
      nodeMap: new Map(),
      nodeOrder: [],
      validEdges: [],
      strictEdges: [],
      orderEdges: [],
      errors,
    };
  }

  const { nodeMap, nodeOrder } = parseNodes(spec.nodes, errors);
  const { validEdges, strictEdges, orderEdges } = parseEdges(spec.edges, nodeMap, errors);
  return { nodeMap, nodeOrder, validEdges, strictEdges, orderEdges, errors };
}

function runKahnStrictBefore(
  nodeOrder: readonly string[],
  strictEdges: readonly CausalDagEdge[],
): { order: string[] | null; cycleNodes: string[] } {
  const adjacency = initAdjacency(nodeOrder);
  const inDegree = new Map<string, number>();
  for (const id of nodeOrder) {
    inDegree.set(id, 0);
  }
  for (const edge of strictEdges) {
    addAdjacency(adjacency, edge.from, edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const id of nodeOrder) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const ordered: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    ordered.push(current);
    const neighbors = adjacency.get(current) ?? [];
    for (const next of neighbors) {
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }

  if (ordered.length === nodeOrder.length) {
    return { order: ordered, cycleNodes: [] };
  }

  const cycleNodes: string[] = [];
  for (const id of nodeOrder) {
    if ((inDegree.get(id) ?? 0) > 0) {
      cycleNodes.push(id);
    }
  }
  return { order: null, cycleNodes };
}

function computeFinishOrderIterative(
  nodeOrder: readonly string[],
  adjacency: Map<string, string[]>,
): string[] {
  const visited = new Set<string>();
  const finishOrder: string[] = [];

  for (const start of nodeOrder) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: Array<{ node: string; nextIdx: number }> = [{ node: start, nextIdx: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const neighbors = adjacency.get(frame.node) ?? [];
      if (frame.nextIdx < neighbors.length) {
        const next = neighbors[frame.nextIdx]!;
        frame.nextIdx += 1;
        if (!visited.has(next)) {
          visited.add(next);
          stack.push({ node: next, nextIdx: 0 });
        }
      } else {
        stack.pop();
        finishOrder.push(frame.node);
      }
    }
  }
  return finishOrder;
}

function computeKosarajuScc(
  nodeOrder: readonly string[],
  orderEdges: readonly CausalDagEdge[],
): { components: string[][]; compIdByNode: Map<string, number> } {
  const forward = initAdjacency(nodeOrder);
  const reverse = initAdjacency(nodeOrder);
  for (const edge of orderEdges) {
    addAdjacency(forward, edge.from, edge.to);
    addAdjacency(reverse, edge.to, edge.from);
  }

  const finishOrder = computeFinishOrderIterative(nodeOrder, forward);
  const assigned = new Set<string>();
  const components: string[][] = [];
  const compIdByNode = new Map<string, number>();

  for (let i = finishOrder.length - 1; i >= 0; i -= 1) {
    const start = finishOrder[i]!;
    if (assigned.has(start)) continue;
    const compIdx = components.length;
    const component: string[] = [];
    const stack: string[] = [start];
    assigned.add(start);

    while (stack.length > 0) {
      const current = stack.pop()!;
      component.push(current);
      compIdByNode.set(current, compIdx);
      const revNeighbors = reverse.get(current) ?? [];
      for (const prev of revNeighbors) {
        if (!assigned.has(prev)) {
          assigned.add(prev);
          stack.push(prev);
        }
      }
    }
    components.push(component);
  }

  return { components, compIdByNode };
}

function detectMixedSccCycles(
  orderEdges: readonly CausalDagEdge[],
  components: readonly string[][],
  compIdByNode: Map<string, number>,
  strictCycleNodeSet: Set<string>,
  errors: CausalDagSpecError[],
): void {
  const hasStrict = new Set<number>();
  const hasWeak = new Set<number>();
  const hasMixedEdgeOutsidePureStrict = new Set<number>();

  for (const edge of orderEdges) {
    const fromComp = compIdByNode.get(edge.from);
    const toComp = compIdByNode.get(edge.to);
    if (fromComp === undefined || fromComp !== toComp) continue;
    if (edge.kind === "strict_before") {
      hasStrict.add(fromComp);
      if (!strictCycleNodeSet.has(edge.from) || !strictCycleNodeSet.has(edge.to)) {
        hasMixedEdgeOutsidePureStrict.add(fromComp);
      }
    } else {
      hasWeak.add(fromComp);
    }
  }

  for (const compIdx of hasStrict) {
    if (!hasWeak.has(compIdx) && !hasMixedEdgeOutsidePureStrict.has(compIdx)) {
      continue;
    }
    const nodes = components[compIdx] ?? [];
    errors.push({
      code: "mixed_scc_strict_cycle",
      nodes: [...nodes],
      message: `Strongly connected component [${nodes.join(", ")}] contains a strict_before contradiction.`,
    });
  }
}

/** Validates a causal DAG specification using Kahn cycle checks on `strict_before`, SCC checks on mixed ordering edges, and independent `mutex` validation. */
export function validateCausalDagSpec(spec: CausalDagSpec): CausalDagSpecValidationResult {
  const ctx = parseSpecContext(spec);
  if (!ctx) {
    return {
      valid: false,
      errors: [{ code: "invalid_spec", message: "DAG specification must contain nodes and edges arrays." }],
      topologicalOrder: null,
      sccComponents: [],
    };
  }
  if (
    ctx.errors.some((err) => err.code === "max_nodes_exceeded" || err.code === "max_edges_exceeded")
  ) {
    return {
      valid: false,
      errors: ctx.errors,
      topologicalOrder: null,
      sccComponents: [],
    };
  }

  const kahn = runKahnStrictBefore(ctx.nodeOrder, ctx.strictEdges);
  const strictCycleNodeSet = new Set<string>(kahn.cycleNodes);
  if (kahn.order === null) {
    ctx.errors.push({
      code: "strict_before_cycle",
      nodes: kahn.cycleNodes,
      message: `Cycle detected among strict_before edges involving [${kahn.cycleNodes.join(", ")}].`,
    });
  }

  const scc = computeKosarajuScc(ctx.nodeOrder, ctx.orderEdges);
  detectMixedSccCycles(ctx.orderEdges, scc.components, scc.compIdByNode, strictCycleNodeSet, ctx.errors);

  const valid = ctx.errors.length === 0;
  return {
    valid,
    errors: ctx.errors,
    topologicalOrder: valid ? kahn.order : null,
    sccComponents: scc.components,
  };
}

function getOrCreateBucket(buckets: Map<string, AttemptBucket>, attemptId: string): AttemptBucket {
  const existing = buckets.get(attemptId);
  if (existing) return existing;
  const created: AttemptBucket = {
    attemptId,
    count: 0,
    overflowed: false,
    hasSeq: false,
    hasNoSeq: false,
    hasMixedSeq: false,
    events: [],
    violations: [],
  };
  buckets.set(attemptId, created);
  return created;
}

function validateEventTiming(raw: Record<string, unknown>, index: number, attemptId: string): {
  ok: true;
  seq: number | undefined;
  endSeq: number | undefined;
} | { ok: false; violation: CausalDagViolation } {
  const seq = raw.seq;
  const endSeq = raw.endSeq;

  if (seq !== undefined && (typeof seq !== "number" || !Number.isFinite(seq))) {
    return {
      ok: false,
      violation: {
        code: "invalid_event",
        attemptId,
        eventIndex: index,
        message: `Event at index ${index} has invalid non-finite seq.`,
      },
    };
  }
  if (endSeq !== undefined) {
    if (seq === undefined) {
      return {
        ok: false,
        violation: {
          code: "invalid_event",
          attemptId,
          eventIndex: index,
          message: `Event at index ${index} specifies endSeq without seq.`,
        },
      };
    }
    if (typeof endSeq !== "number" || !Number.isFinite(endSeq) || endSeq < seq) {
      return {
        ok: false,
        violation: {
          code: "invalid_event",
          attemptId,
          eventIndex: index,
          message: `Event at index ${index} has invalid endSeq (must be finite and >= seq).`,
        },
      };
    }
  }
  return {
    ok: true,
    seq: seq as number | undefined,
    endSeq: endSeq as number | undefined,
  };
}

function collectAttemptBuckets(
  events: readonly CausalDagEvent[],
  specNodeMap: Map<string, CausalDagNode>,
  options: VerifyCausalDagOptions | undefined,
): { buckets: Map<string, AttemptBucket>; topLevelViolations: CausalDagViolation[] } {
  const buckets = new Map<string, AttemptBucket>();
  const topLevelViolations: CausalDagViolation[] = [];

  if (options?.expectedAttemptIds) {
    for (const attemptId of options.expectedAttemptIds) {
      if (isNonEmptyString(attemptId)) {
        getOrCreateBucket(buckets, attemptId);
      }
    }
  }

  for (let i = 0; i < events.length; i += 1) {
    if (!Object.hasOwn(events, i) || !isPlainRecord(events[i])) {
      topLevelViolations.push({
        code: "invalid_event",
        attemptId: null,
        eventIndex: i,
        message: `Invalid event entry at index ${i}.`,
      });
      continue;
    }
    const raw = events[i] as unknown as Record<string, unknown>;
    if (!isNonEmptyString(raw.attemptId)) {
      topLevelViolations.push({
        code: "invalid_event",
        attemptId: null,
        eventIndex: i,
        message: `Event at index ${i} must have a non-empty attemptId.`,
      });
      continue;
    }

    const bucket = getOrCreateBucket(buckets, raw.attemptId);
    bucket.count += 1;
    if (bucket.count > MAX_EVENTS_PER_ATTEMPT) {
      bucket.overflowed = true;
      continue;
    }

    if (!isNonEmptyString(raw.nodeId)) {
      bucket.violations.push({
        code: "invalid_event",
        attemptId: bucket.attemptId,
        eventIndex: i,
        message: `Event at index ${i} must have a non-empty nodeId.`,
      });
      continue;
    }

    const timing = validateEventTiming(raw, i, bucket.attemptId);
    if (!timing.ok) {
      bucket.violations.push(timing.violation);
      continue;
    }

    if (timing.seq !== undefined) {
      bucket.hasSeq = true;
    } else {
      bucket.hasNoSeq = true;
    }
    if (bucket.hasSeq && bucket.hasNoSeq) {
      bucket.hasMixedSeq = true;
    }

    if (!specNodeMap.has(raw.nodeId)) {
      if (options?.rejectUnknownEventNodes === true) {
        bucket.violations.push({
          code: "unknown_event_node",
          attemptId: bucket.attemptId,
          nodeId: raw.nodeId,
          eventIndex: i,
          message: `Event at index ${i} references unknown node "${raw.nodeId}".`,
        });
      }
      continue;
    }

    bucket.events.push({
      index: i,
      nodeId: raw.nodeId,
      seq: timing.seq,
      endSeq: timing.endSeq,
    });
  }

  return { buckets, topLevelViolations };
}

function buildNormalizedNodeIndex(bucket: AttemptBucket): Map<string, NormalizedEvent[]> {
  const byNode = new Map<string, NormalizedEvent[]>();
  for (const ev of bucket.events) {
    const pos = bucket.hasSeq ? ev.seq! : ev.index;
    const entry: NormalizedEvent = {
      index: ev.index,
      pos,
      end: ev.endSeq ?? null,
    };
    const list = byNode.get(ev.nodeId);
    if (list) {
      list.push(entry);
    } else {
      byNode.set(ev.nodeId, [entry]);
    }
  }
  if (bucket.hasSeq) {
    for (const list of byNode.values()) {
      list.sort((a, b) => a.pos - b.pos || a.index - b.index);
    }
  }
  return byNode;
}

function satisfiesOrder(uPos: number, vPos: number, strict: boolean): boolean {
  return strict ? uPos < vPos : uPos <= vPos;
}

function checkOrderingEdge(
  attemptId: string,
  edge: CausalDagEdge,
  byNode: Map<string, NormalizedEvent[]>,
): CausalDagViolation | null {
  const uEvents = byNode.get(edge.from) ?? [];
  const vEvents = byNode.get(edge.to) ?? [];
  const policy = edge.repetition ?? "first_before_first";
  const strict = edge.kind === "strict_before";
  const violationCode = strict ? "strict_before_violation" : "before_or_same_violation";

  if (vEvents.length === 0) return null;

  if (policy === "each_before_next") {
    for (let vi = 0; vi < vEvents.length; vi += 1) {
      if (vi >= uEvents.length || !satisfiesOrder(uEvents[vi]!.pos, vEvents[vi]!.pos, strict)) {
        return {
          code: violationCode,
          attemptId,
          from: edge.from,
          to: edge.to,
          edgeKind: edge.kind,
          repetition: policy,
          message: `Edge "${edge.from}" ${edge.kind} "${edge.to}" violated under policy ${policy} at occurrence ${vi}.`,
        };
      }
    }
    return null;
  }

  if (uEvents.length === 0) return null;

  const uRef = policy === "all_before_first" ? uEvents[uEvents.length - 1]!.pos : uEvents[0]!.pos;
  const vRef = vEvents[0]!.pos;
  if (!satisfiesOrder(uRef, vRef, strict)) {
    return {
      code: violationCode,
      attemptId,
      from: edge.from,
      to: edge.to,
      edgeKind: edge.kind,
      repetition: policy,
      message: `Edge "${edge.from}" ${edge.kind} "${edge.to}" violated under policy ${policy} (${uRef} vs ${vRef}).`,
    };
  }
  return null;
}

function checkMutexEdge(
  attemptId: string,
  edge: CausalDagEdge,
  byNode: Map<string, NormalizedEvent[]>,
): CausalDagViolation | null {
  const uEvents = byNode.get(edge.from) ?? [];
  const vEvents = byNode.get(edge.to) ?? [];
  if (uEvents.length === 0 || vEvents.length === 0) return null;

  const hasIntervals = uEvents.some((ev) => ev.end !== null) || vEvents.some((ev) => ev.end !== null);
  if (!hasIntervals) {
    return {
      code: "mutex_violation",
      attemptId,
      from: edge.from,
      to: edge.to,
      edgeKind: "mutex",
      message: `Mutually exclusive nodes "${edge.from}" and "${edge.to}" coexisted in attempt "${attemptId}".`,
    };
  }

  let i = 0;
  let j = 0;
  while (i < uEvents.length && j < vEvents.length) {
    const a = uEvents[i]!;
    const b = vEvents[j]!;
    const aEnd = a.end ?? a.pos;
    const bEnd = b.end ?? b.pos;
    if (a.pos <= bEnd && b.pos <= aEnd) {
      return {
        code: "mutex_violation",
        attemptId,
        from: edge.from,
        to: edge.to,
        edgeKind: "mutex",
        message: `Mutually exclusive intervals for "${edge.from}" [${a.pos}, ${aEnd}] and "${edge.to}" [${b.pos}, ${bEnd}] overlapped.`,
      };
    }
    if (aEnd < b.pos) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return null;
}

function evaluateAttemptBucket(bucket: AttemptBucket, ctx: ParsedSpecContext): CausalDagAttemptResult {
  const violations = [...bucket.violations];
  if (bucket.overflowed) {
    violations.push({
      code: "max_events_per_attempt_exceeded",
      attemptId: bucket.attemptId,
      eventCount: bucket.count,
      limit: MAX_EVENTS_PER_ATTEMPT,
      message: `Attempt "${bucket.attemptId}" event count ${bucket.count} exceeds MAX_EVENTS_PER_ATTEMPT (${MAX_EVENTS_PER_ATTEMPT}).`,
    });
    return { attemptId: bucket.attemptId, valid: false, eventCount: bucket.count, violations };
  }
  if (bucket.hasMixedSeq) {
    violations.push({
      code: "mixed_seq_presence",
      attemptId: bucket.attemptId,
      message: `Attempt "${bucket.attemptId}" mixes events with and without explicit seq values.`,
    });
    return { attemptId: bucket.attemptId, valid: false, eventCount: bucket.count, violations };
  }

  const byNode = buildNormalizedNodeIndex(bucket);
  for (const nodeId of ctx.nodeOrder) {
    if (ctx.nodeMap.get(nodeId)?.required === true && (byNode.get(nodeId)?.length ?? 0) === 0) {
      violations.push({
        code: "missing_required_node",
        attemptId: bucket.attemptId,
        nodeId,
        message: `Required node "${nodeId}" is missing in attempt "${bucket.attemptId}".`,
      });
    }
  }

  for (const edge of ctx.validEdges) {
    const violation =
      edge.kind === "mutex"
        ? checkMutexEdge(bucket.attemptId, edge, byNode)
        : checkOrderingEdge(bucket.attemptId, edge, byNode);
    if (violation) {
      violations.push(violation);
    }
  }

  return {
    attemptId: bucket.attemptId,
    valid: violations.length === 0,
    eventCount: bucket.count,
    violations,
  };
}

/** Verifies causal DAG ordering and mutual-exclusion constraints independently per `attemptId`. */
export function verifyCausalDag(
  spec: CausalDagSpec,
  events: readonly CausalDagEvent[],
  options?: VerifyCausalDagOptions,
): CausalDagVerificationResult {
  const specValidation = validateCausalDagSpec(spec);
  if (!specValidation.valid) {
    const violations: CausalDagViolation[] = specValidation.errors.map((err) => ({
      code: "invalid_spec",
      attemptId: null,
      specErrorCode: err.code,
      nodeId: err.nodeId,
      from: err.from,
      to: err.to,
      edgeKind: err.edgeKind,
      message: err.message,
    }));
    return { valid: false, specValidation, attempts: [], violations };
  }

  if (!Array.isArray(events)) {
    return {
      valid: false,
      specValidation,
      attempts: [],
      violations: [
        {
          code: "invalid_event",
          attemptId: null,
          message: "Events input must be an array.",
        },
      ],
    };
  }

  const ctx = parseSpecContext(spec)!;
  const { buckets, topLevelViolations } = collectAttemptBuckets(events, ctx.nodeMap, options);
  const attempts: CausalDagAttemptResult[] = [];
  const violations: CausalDagViolation[] = [...topLevelViolations];

  for (const bucket of buckets.values()) {
    const result = evaluateAttemptBucket(bucket, ctx);
    attempts.push(result);
    violations.push(...result.violations);
  }

  return {
    valid: violations.length === 0,
    specValidation,
    attempts,
    violations,
  };
}
