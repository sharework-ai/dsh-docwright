import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
// The primitives package pulls a CSS import node cannot load; the smoke only
// needs Button to exist as a component.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: (props: Record<string, unknown>) => createElement('button', props as never),
  Input: () => null,
  Pill: (props: Record<string, unknown>) => createElement('span', props as never),
  SegmentedTabs: () => null,
  Switch: () => null,
}))
import { layoutGraph, PackGraphSection } from '../src/client/PackGraph.tsx'
import type { UiPackEntry } from '../src/client/api.ts'

const pack = (name: string, consumes: readonly string[], version = '1.0.0'): UiPackEntry => ({
  name, version, description: { en: 'demo' }, scope: 'topic', consumes,
  origin: { kind: 'packsDir', root: '/home/x/.docwright/packs' }, params: [],
})

const input = {
  packs: [
    pack('cosmic-context', []),
    pack('cosmic-plan', ['cosmic-context'], '0.7.2'),
    pack('cosmic-req', ['cosmic-plan'], '0.7.4'),
    pack('ghost-consumer', ['never-installed'], '0.1.0'),
    pack('loop-a', ['loop-b']),
    pack('loop-b', ['loop-a']),
  ],
  cycles: [['loop-a', 'loop-b', 'loop-a'] as readonly string[]],
  disabledNames: new Set(['loop-b']),
  suites: new Map([['cosmic-plan', ['cosmic']], ['cosmic-req', ['cosmic']]]),
  labels: { cycle: '循环依赖', missing: '缺失上游', disabled: '已停用' },
}

// The pack graph's layout math + section render, pinned by an SSR smoke
// (missingPrimitives precedent: pure client logic gets a node-side test; the
// visual canvas itself stays on the headless-browser acceptance lane).
describe('PackGraph layout + section render (SSR smoke)', () => {
  it('dagre lays the chain out left-to-right with all edges and the cycle flagged', () => {
    const { nodes, edges, revision } = layoutGraph(input)
    const pos = new Map(nodes.map(n => [n.id, n.position.x]))
    // Generation order reads left → right: upstream sits left of its consumer.
    expect(pos.get('cosmic-context')!).toBeLessThan(pos.get('cosmic-plan')!)
    expect(pos.get('cosmic-plan')!).toBeLessThan(pos.get('cosmic-req')!)
    // Five consumes edges + one missing-upstream pseudo node.
    expect(nodes.map(n => n.id).sort()).toEqual(['cosmic-context', 'cosmic-plan', 'cosmic-req', 'ghost-consumer', 'loop-a', 'loop-b', 'never-installed'])
    expect(edges).toHaveLength(5)
    // The loop's both edges carry the red cycle marker color; the plain edges do not.
    const red = edges.filter(e => (e.style as { stroke: string }).stroke === '#dc2626')
    expect(red.map(e => e.id).sort()).toEqual(['loop-a->loop-b', 'loop-b->loop-a'])
    // Suite color lands on the members' nodes; the missing pseudo node carries the missing label.
    const plan = nodes.find(n => n.id === 'cosmic-plan')!
    expect(plan.data.suiteColor).toBe('#155dfc')
    expect(nodes.find(n => n.id === 'never-installed')!.data.version).toBeUndefined()
    expect(nodes.find(n => n.id === 'loop-b')!.data.disabled).toBe(true)
    // Revision changes when the pack set changes (the canvas remounts + refits).
    const other = layoutGraph({ ...input, packs: input.packs.slice(0, 3) })
    expect(other.revision).not.toBe(revision)
  })

  it('the section renders closed without crashing (SSR)', () => {
    const html = renderToString(createElement(PackGraphSection, { ...input, t: (key: string) => (input.labels as Record<string, string>)[key] ?? key, onFocusPack: () => {} }))
    expect(html).toContain('graphToggle')
    expect(html).toContain('button')
  })
})
