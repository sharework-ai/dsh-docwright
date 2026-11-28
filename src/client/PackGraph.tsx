/**
 * The pack relationship graph (docs/designs/pack-graph.md): the consumes
 * chains of the installed packs at the bottom of the Suites & packs view.
 * Rendering leans on two libraries instead of hand-rolled canvas math —
 * @xyflow/react (React Flow: panning, zooming, fit-view, edges with arrow
 * markers, custom nodes as React elements) computes nothing but draws, and
 * @dagrejs/dagre computes the layered layout (upstream left, downstream
 * right, so a chain reads in generation order). Data is already on hand: the
 * params payload's packs[].consumes + cycles — no extra route.
 *
 * Reading the picture: every edge runs consumed → consumer; red edges are
 * the payload's cycles; a consumed pack that is not installed renders as a
 * dashed red pseudo node (the same red the dependency chips use); disabled
 * packs dim; the colored dot is suite membership. Clicking a real pack's
 * node jumps to its card (the anchors the chips already use).
 */
import { createElement as h, useMemo, useState } from 'react'
import { Background, Controls, Handle, MarkerType, Position, ReactFlow } from '@xyflow/react'
import type { Edge, Node, NodeProps } from '@xyflow/react'
import dagre, { Graph as DagreGraph } from '@dagrejs/dagre'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { packAnchorId } from './ParamsSection.tsx'
import type { UiPackEntry } from './api.ts'
import type { Translate } from './locales.ts'

/** Node geometry — dagre positions centers; the box is centered around them. */
const NODE_W = 176
const NODE_H = 56
/** Host state red (the same family the dependency chips use). */
const CYCLE_COLOR = '#dc2626'
/** Translucent slate: readable on light and dark without a theme token. */
const EDGE_COLOR = 'rgba(100, 116, 139, 0.55)'
/** Suite membership dots: one palette, assigned to suite names in sort order. */
const SUITE_COLORS = ['#155dfc', '#7c3aed', '#0d9488', '#ca8a04', '#db2777', '#ea580c'] as const

interface PackNodeData extends Record<string, unknown> {
  pack: string
  /** Undefined on a missing pseudo node (consumed but not installed). */
  version: string | undefined
  originKind: string | undefined
  disabled: boolean
  onCycle: boolean
  suiteColor: string | undefined
  labels: { cycle: string; missing: string; disabled: string }
}

type PackNode = Node<PackNodeData>

/** The custom node: identity rows inside a hairline shell; handles invisible (edges are pre-routed, nothing connects). */
function PackNodeView(props: NodeProps<PackNode>): ReturnType<typeof h> {
  const d = props.data
  const missing = d.version === undefined
  return h('div', {
    style: {
      width: NODE_W,
      height: NODE_H,
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
      gap: 2,
      padding: '5px 10px',
      borderRadius: 'var(--dsw-radius-lg, 12px)',
      border: `1px ${missing ? 'dashed' : 'solid'} ${d.onCycle ? CYCLE_COLOR : 'var(--dsw-alias-border-l3, rgba(100, 116, 139, 0.45))'}`,
      background: 'var(--dsw-alias-bg-layer-1, #fff)',
      color: 'var(--dsw-alias-label-primary, inherit)',
      fontSize: 12,
      lineHeight: 1.3,
      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.06)',
      opacity: d.disabled ? 0.5 : 1,
    },
  },
  h(Handle, { type: 'target', position: Position.Left, isConnectable: false, style: { opacity: 0, pointerEvents: 'none' } }),
  h(Handle, { type: 'source', position: Position.Right, isConnectable: false, style: { opacity: 0, pointerEvents: 'none' } }),
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
    d.suiteColor !== undefined
      ? h('span', { title: d.pack, style: { width: 8, height: 8, borderRadius: 999, background: d.suiteColor, flex: 'none' } })
      : null,
    h('span', { title: d.pack, style: { fontFamily: 'var(--dsw-code-family, monospace)', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, d.pack),
    d.version !== undefined
      ? h('span', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: 10, flex: 'none' } }, `v${d.version}`)
      : null),
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 10, color: 'var(--dsw-alias-label-secondary, inherit)' } },
    d.originKind !== undefined ? h('span', null, d.originKind) : null,
    d.onCycle ? h('span', { style: { color: CYCLE_COLOR, fontWeight: 600 } }, d.labels.cycle) : null,
    missing ? h('span', { style: { color: CYCLE_COLOR } }, d.labels.missing) : null,
    d.disabled ? h('span', null, d.labels.disabled) : null))
}

const nodeTypes = { pack: PackNodeView }

/** Suite dot colors: suite names sorted once, palette assigned by index. */
function suiteColors(suites: ReadonlyMap<string, readonly string[]>): ReadonlyMap<string, string> {
  const names = [...new Set([...suites.values()].flat())].sort()
  return new Map(names.map((name, i) => [name, SUITE_COLORS[i % SUITE_COLORS.length]!]))
}

interface GraphInput {
  packs: readonly UiPackEntry[]
  cycles: readonly (readonly string[])[]
  disabledNames: ReadonlySet<string>
  suites: ReadonlyMap<string, readonly string[]>
  labels: { cycle: string; missing: string; disabled: string }
}

/** dagre layered layout over the consumes edges; deterministic (sorted ids, deduped edges). Exported for the render-smoke lane (missingPrimitives precedent). */
export function layoutGraph(input: GraphInput): { nodes: PackNode[]; edges: Edge[]; revision: string } {
  const byName = new Map(input.packs.map(p => [p.name, p]))
  const cycleNodes = new Set(input.cycles.flat())
  const cycleEdgeKeys = new Set<string>()
  for (const cycle of input.cycles) {
    // Path [a, b, a]: a consumes b, b consumes a — mark both projected edges.
    for (let i = 0; i + 1 < cycle.length; i++) {
      cycleEdgeKeys.add(`${cycle[i]}>${cycle[i + 1]}`)
      cycleEdgeKeys.add(`${cycle[i + 1]}>${cycle[i]}`)
    }
  }
  const ids = [...new Set([...input.packs.map(p => p.name), ...input.packs.flatMap(p => [...p.consumes])])].sort()
  const colors = suiteColors(input.suites)
  const graph = new DagreGraph()
  graph.setGraph({ rankdir: 'LR', nodesep: 26, ranksep: 72, marginx: 16, marginy: 16 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const id of ids) graph.setNode(id, { width: NODE_W, height: NODE_H })
  const edges: Edge[] = []
  const seenEdges = new Set<string>()
  for (const pack of input.packs) {
    for (const up of [...new Set(pack.consumes)]) {
      if (seenEdges.has(`${up}>${pack.name}`)) continue
      seenEdges.add(`${up}>${pack.name}`)
      const onCycle = cycleEdgeKeys.has(`${up}>${pack.name}`)
      const color = onCycle ? CYCLE_COLOR : EDGE_COLOR
      edges.push({
        id: `${up}->${pack.name}`,
        source: up,
        target: pack.name,
        type: 'smoothstep',
        style: { stroke: color, strokeWidth: onCycle ? 2 : 1.4 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
      })
      graph.setEdge(up, pack.name)
    }
  }
  dagre.layout(graph)
  const nodes: PackNode[] = ids.map(id => {
    const pos = graph.node(id) as { x: number; y: number }
    const entry = byName.get(id)
    const suiteList = entry !== undefined ? (input.suites.get(id) ?? []) : []
    return {
      id,
      position: { x: pos.x - NODE_W / 2, y: pos.y - NODE_H / 2 },
      type: 'pack',
      data: {
        pack: id,
        version: entry?.version,
        originKind: entry?.origin.kind,
        disabled: input.disabledNames.has(id),
        onCycle: cycleNodes.has(id),
        suiteColor: suiteList.length > 0 ? colors.get(suiteList[0]!) : undefined,
        labels: input.labels,
      },
    }
  })
  const revision = [...input.packs.map(p => `${p.name}@${p.version}:${p.consumes.join(',')}`), ...input.cycles.map(c => c.join('>'))].join('|')
  return { nodes, edges, revision }
}

const canvasClass = 'dw-graph-canvas border-[0.5px] border-[var(--dsw-alias-border-l4,transparent)] rounded-[var(--dsw-radius-xl,20px)] bg-[var(--dsw-alias-bg-layer-1,transparent)] overflow-hidden'
const muted = 'text-[var(--dsw-alias-label-secondary,inherit)]'

/** The packs view's bottom section: the toggle, then intro + legend + canvas. */
export function PackGraphSection(props: {
  packs: readonly UiPackEntry[]
  cycles: readonly (readonly string[])[]
  disabledNames: ReadonlySet<string>
  suites: ReadonlyMap<string, readonly string[]>
  t: Translate
  onJump: (view: 'packs' | 'suites', anchor: string) => void
}) {
  const { t } = props
  const [open, setOpen] = useState(false)
  const labels = useMemo(() => ({ cycle: t('graphCycle'), missing: t('graphMissing'), disabled: t('graphDisabled') }), [t])
  const graph = useMemo(() => layoutGraph({ packs: props.packs, cycles: props.cycles, disabledNames: props.disabledNames, suites: props.suites, labels }),
    [props.packs, props.cycles, props.disabledNames, props.suites, labels])
  const byName = useMemo(() => new Map(props.packs.map(p => [p.name, p])), [props.packs])
  const legendChip = (color: string, dashed: boolean, label: string) =>
    h('span', { key: label, className: 'inline-flex items-center gap-1', style: { fontSize: 11 } },
      h('span', { style: { width: 14, height: 0, borderTop: `1.5px ${dashed ? 'dashed' : 'solid'} ${color}` } }),
      label)
  return h('div', { className: 'mt-3' },
    h(Button, { size: 'sm', variant: 'ghost', onClick: () => setOpen(v => !v) }, `${open ? '▾' : '▸'} ${t('graphToggle')}`),
    open
      ? props.packs.length === 0
        ? h('p', { className: muted }, t('empty'))
        : h('div', null,
            h('p', { className: `${muted} mt-1 mb-1.5` }, t('graphIntro')),
            h('div', { className: 'flex gap-3 flex-wrap mb-1.5' },
              legendChip(CYCLE_COLOR, false, t('graphCycle')),
              legendChip(CYCLE_COLOR, true, t('graphMissing')),
              legendChip(EDGE_COLOR, false, t('graphDisabled'))),
            h('div', { className: canvasClass, style: { height: 440 } },
              h(ReactFlow, {
                key: graph.revision,
                defaultNodes: graph.nodes,
                defaultEdges: graph.edges,
                nodeTypes,
                fitView: true,
                fitViewOptions: { padding: 0.15 },
                minZoom: 0.2,
                maxZoom: 1.6,
                nodesConnectable: false,
                elementsSelectable: false,
                onNodeClick: (_event, node) => {
                  const entry = byName.get(node.id)
                  if (entry !== undefined) props.onJump('packs', packAnchorId(entry.origin, entry.name))
                },
              },
              h(Background, { gap: 20, size: 1.2, color: 'rgba(100, 116, 139, 0.28)' }),
              h(Controls, { showInteractive: false }))))
      : null)
}
