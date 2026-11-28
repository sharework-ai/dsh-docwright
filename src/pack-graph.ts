import type { Pack } from './pack.ts'

/**
 * Pack relationship graph (docs/designs/pack-graph.md): pure projections over
 * the merged pack map's `consumes` edges, shared by every check point — the
 * authoring gate (pack-check), the install lane (pack-manage), the load path
 * (index.ts → params payload → the settings-page graph), and the model face
 * (doc_packs reporting + doc_generate's cycle refusal). Unknown consumed
 * names contribute nothing — they cannot resolve at call time either (the
 * same rule params-rpc's role BFS applies).
 *
 * Cycle detection reports ONE representative cycle per cyclic strongly
 * connected component (not every elementary cycle): a component of 3+ packs
 * can hold many overlapping loops, and for "this chain can never be rooted"
 * one concrete loop per component is the actionable fact. The extraction is
 * deterministic: sorted pack names and sorted per-pack edges, so the report
 * is stable across runs and surfaces.
 */

/**
 * One detected consumes cycle: pack names along the loop, the head repeated
 * at the end so the path reads closed ("a → b → a"). A self-consume is
 * ["a", "a"]. Cycles are deduplicated up to rotation (the same loop walked
 * from a different starting pack reports once).
 */
export type ConsumesCycle = readonly string[]

/** Canonical identity of a cycle: its smallest rotation, joined (rotation-dedup key). */
export function cycleKey(cycle: readonly string[]): string {
  const core = cycle.slice(0, -1)
  let best = core.join('|')
  for (let i = 1; i < core.length; i++) {
    const rotated = [...core.slice(i), ...core.slice(0, i)].join('|')
    if (rotated < best) best = rotated
  }
  return best
}

/** "a → b → a" — the display form every error and report surface uses. */
export function formatConsumesCycle(cycle: ConsumesCycle): string {
  return cycle.join(' → ')
}

/** Per-pack out-edges restricted to loaded packs, sorted; self-edges kept. */
function sortedEdges(packs: ReadonlyMap<string, Pack>): ReadonlyMap<string, readonly string[]> {
  const edges = new Map<string, readonly string[]>()
  for (const [name, pack] of packs) {
    edges.set(name, [...new Set(pack.manifest.consumes.filter(up => packs.has(up)))].sort())
  }
  return edges
}

/** Tarjan's strongly connected components over the consumes graph (recursive; pack sets are small). */
function stronglyConnected(edges: ReadonlyMap<string, readonly string[]>): readonly ReadonlySet<string>[] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const components: Set<string>[] = []
  let counter = 0
  const visit = (name: string): void => {
    index.set(name, counter)
    low.set(name, counter)
    counter++
    stack.push(name)
    onStack.add(name)
    for (const up of edges.get(name) ?? []) {
      if (!index.has(up)) {
        visit(up)
        low.set(name, Math.min(low.get(name)!, low.get(up)!))
      } else if (onStack.has(up)) {
        low.set(name, Math.min(low.get(name)!, index.get(up)!))
      }
    }
    if (low.get(name) === index.get(name)) {
      const component = new Set<string>()
      for (;;) {
        const member = stack.pop()!
        onStack.delete(member)
        component.add(member)
        if (member === name) break
      }
      components.push(component)
    }
  }
  for (const name of [...edges.keys()].sort()) {
    if (!index.has(name)) visit(name)
  }
  return components
}

/** Shortest concrete loop through one cyclic component: BFS inside the component from its smallest member back to itself. */
function cycleIn(edges: ReadonlyMap<string, readonly string[]>, component: ReadonlySet<string>): ConsumesCycle {
  const start = [...component].sort()[0]!
  if ((edges.get(start) ?? []).includes(start)) return [start, start]
  const parent = new Map<string, string>()
  const seen = new Set<string>([start])
  const queue: string[] = [start]
  let meet: string | undefined
  while (queue.length > 0 && meet === undefined) {
    const current = queue.shift()!
    for (const next of edges.get(current) ?? []) {
      if (!component.has(next)) continue
      if (next === start) {
        parent.set(start, current)
        meet = current
        break
      }
      if (!seen.has(next)) {
        seen.add(next)
        parent.set(next, current)
        queue.push(next)
      }
    }
  }
  const walked: string[] = []
  let cursor: string | undefined = meet
  while (cursor !== undefined && cursor !== start) {
    walked.unshift(cursor)
    cursor = parent.get(cursor)
  }
  return [start, ...walked, start]
}

const isCyclic = (edges: ReadonlyMap<string, readonly string[]>, component: ReadonlySet<string>): boolean =>
  component.size > 1 || (edges.get([...component][0]!) ?? []).includes([...component][0]!)

/**
 * One representative cycle per cyclic component, sorted by canonical key.
 * A cycle-free map returns []. Unknown consumed names are skipped.
 */
export function detectConsumesCycles(packs: ReadonlyMap<string, Pack>): readonly ConsumesCycle[] {
  const edges = sortedEdges(packs)
  const cycles = stronglyConnected(edges)
    .filter(component => isCyclic(edges, component))
    .map(component => cycleIn(edges, component))
  const seen = new Set<string>()
  const unique = cycles.filter(cycle => {
    const key = cycleKey(cycle)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.sort((a, b) => (cycleKey(a) < cycleKey(b) ? -1 : 1))
}

/**
 * The cycle a given pack sits on (its component's representative loop), or
 * undefined when the pack's chain is rooted — the doc_generate refusal's lookup.
 */
export function consumesCycleOf(packs: ReadonlyMap<string, Pack>, name: string): ConsumesCycle | undefined {
  if (!packs.has(name)) return undefined
  const edges = sortedEdges(packs)
  const component = stronglyConnected(edges).find(c => c.has(name))
  if (component === undefined || !isCyclic(edges, component)) return undefined
  return cycleIn(edges, component)
}
