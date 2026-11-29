import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerTools } from '../src/index.ts'
import { cycleKey, consumesCycleOf, detectConsumesCycles, formatConsumesCycle } from '../src/pack-graph.ts'
import type { Pack } from '../src/pack.ts'
import { buildParamsPayload } from '../src/params-rpc.ts'
import { checkPacks } from '../src/pack-check.ts'
import { defineDocGenerateTool, defineDocPacksTool } from '../src/tools.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Manifest-only pack stand-in: the graph projections and the tools' early paths read manifest fields only. */
function packOf(name: string, consumes: readonly string[]): Pack {
  return {
    manifest: { name, version: '1', description: 'd', scope: 'topic', consumes, languages: ['en'] },
    origin: { kind: 'builtin', root: '/x' },
  } as never as Pack
}

function graphOf(entries: readonly (readonly [string, readonly string[]])[]): Map<string, Pack> {
  return new Map(entries.map(([name, consumes]) => [name, packOf(name, consumes)]))
}

describe('detectConsumesCycles', () => {
  it('returns empty on a rooted chain and on unknown consumed names', () => {
    const chain = graphOf([
      ['context', []],
      ['plan', ['context', 'ghost-upstream']],
      ['req', ['plan']],
    ])
    expect(detectConsumesCycles(chain)).toEqual([])
  })

  it('finds a two-pack loop with the head repeated at the end', () => {
    const loops = detectConsumesCycles(graphOf([
      ['a', ['b']],
      ['b', ['a']],
      ['solo', []],
    ]))
    expect(loops).toHaveLength(1)
    expect(formatConsumesCycle(loops[0]!)).toBe('a → b → a')
  })

  it('finds a self-consume as a one-node loop', () => {
    const loops = detectConsumesCycles(graphOf([['narcissus', ['narcissus']]]))
    expect(loops).toEqual([['narcissus', 'narcissus']])
  })

  it('reports one representative loop per cyclic component and skips rooted components', () => {
    // Component 1: a ⇄ b. Component 2: c → d → c → e, a rooted tail e.
    const loops = detectConsumesCycles(graphOf([
      ['a', ['b']],
      ['b', ['a']],
      ['c', ['d']],
      ['d', ['c']],
      ['e', ['c']],
    ]))
    expect(loops.map(c => formatConsumesCycle(c)).sort()).toEqual(['a → b → a', 'c → d → c'])
  })

  it('is deterministic regardless of map insertion order and dedupes rotations', () => {
    const left = graphOf([['m', ['n']], ['n', ['o']], ['o', ['m']]])
    const right = new Map([...left.entries()].reverse())
    expect(detectConsumesCycles(left)).toEqual(detectConsumesCycles(right))
    // The same 3-loop is one cycle no matter which member the walk starts from.
    expect(detectConsumesCycles(left)).toHaveLength(1)
    expect(detectConsumesCycles(left)[0]).toHaveLength(4) // head + 3 members + head
  })

  it('ignores consumes entries pointing outside the loaded set when deciding cycles', () => {
    const packs = graphOf([
      ['a', ['b']],
      ['b', []],
    ])
    expect(detectConsumesCycles(packs)).toEqual([])
  })
})

describe('cycleKey', () => {
  it('is rotation-invariant', () => {
    expect(cycleKey(['a', 'b', 'a'])).toBe(cycleKey(['b', 'a', 'b']))
    expect(cycleKey(['a', 'b', 'a'])).toBe('a|b')
  })
})

describe('consumesCycleOf', () => {
  it('returns the pack\'s component loop for a member and undefined outside cycles', () => {
    const packs = graphOf([
      ['a', ['b']],
      ['b', ['a']],
      ['c', ['a']],
    ])
    expect(consumesCycleOf(packs, 'a')).toEqual(['a', 'b', 'a'])
    expect(consumesCycleOf(packs, 'b')).toEqual(['a', 'b', 'a'])
    expect(consumesCycleOf(packs, 'c')).toBeUndefined()
    expect(consumesCycleOf(packs, 'ghost')).toBeUndefined()
  })
})

/** Minimal loadable pack files (the loader fully validates every file). */
function packFiles(name: string, consumes: readonly string[]): Record<string, string> {
  return {
    'manifest.json': JSON.stringify({ name, version: '0.1.0', description: 'demo', consumes, languages: ['zh-CN'], scope: 'topic' }),
    'schema.json': '{"type":"object"}',
    'rules/zh-CN.json': '[]',
    'prompts/zh-CN.md': `# ${name}\n\n{{materials}}\n`,
    'templates/zh-CN.hbs': 't',
    'samples/golden.json': '{}',
  }
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content, 'utf8')
  }
}

describe('check points (docs/designs/pack-graph.md)', () => {
  const tempRoots: string[] = []
  async function tempRoot(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempRoots.push(dir)
    return dir
  }
  afterEach(async () => {
    while (tempRoots.length > 0) await rm(tempRoots.pop()!, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('doc_packs reports the cycles so the model knows the dead ends before calling', async () => {
    const deps = { packs: graphOf([['a', ['b']], ['b', ['a']], ['solo', []]]), config: {} }
    const out = await defineDocPacksTool(deps as never).execute({}, undefined) as { cycles?: readonly string[][]; cycleHint?: string }
    expect(out.cycles).toEqual([['a', 'b', 'a']])
    expect(out.cycleHint).toContain('consumes cycle')
  })

  it('doc_packs omits the field when every chain is rooted', async () => {
    const deps = { packs: graphOf([['a', []]]), config: {} }
    const out = await defineDocPacksTool(deps as never).execute({}, undefined) as { cycles?: readonly string[][] }
    expect(out.cycles).toBeUndefined()
  })

  it('doc_generate refuses a pack on a cycle before any gate work, naming the loop', async () => {
    // The route check now runs even earlier by design (an infra gap beats a
    // gate round); with a route present the cycle refusal still precedes the
    // param gate.
    const deps = { packs: graphOf([['a', ['b']], ['b', ['a']]]), config: { provider: 'p', model: 'm' } }
    await expect(defineDocGenerateTool(deps as never).execute({ pack: 'a' } as never, undefined)).rejects.toThrow(/consumes cycle \(a → b → a\)/)
  })

  it('doc_generate lets rooted packs past the cycle gate (they fail later, for other reasons)', async () => {
    const deps = { packs: graphOf([['a', ['b']], ['b', ['a']], ['solo', []]]), config: { provider: 'p', model: 'm' } }
    // 'solo' passes the cycle refusal and dies at the materials gate instead —
    // proof the gate does not over-block rooted chains.
    await expect(defineDocGenerateTool(deps as never).execute({ pack: 'solo' } as never, undefined)).rejects.toThrow(/materials must not be empty/)
  })

  it('pack:check fails a looped root with one failure per loop', async () => {
    const root = await tempRoot('docwright-check-cycle-')
    await writeTree(join(root, 'loop-a'), packFiles('loop-a', ['loop-b']))
    await writeTree(join(root, 'loop-b'), packFiles('loop-b', ['loop-a']))
    const report = await checkPacks(root)
    expect(report.green).toBe(false)
    expect(report.failures.filter(f => f.includes('consumes cycle'))).toHaveLength(1)
    expect(report.failures.find(f => f.includes('consumes cycle'))).toContain('loop-a → loop-b → loop-a')
  })

  it('the params payload carries the cycles for the settings-page graph', () => {
    const payload = buildParamsPayload(graphOf([['a', ['b']], ['b', ['a']]]), {}, { confirmPolicy: 'none' } as never)
    expect(payload.cycles).toEqual([['a', 'b', 'a']])
  })

  it('a looped packsDir does not brick the load: tools still register, the operator gets a warning', async () => {
    const packsDir = await tempRoot('docwright-load-cycle-')
    await writeTree(join(packsDir, 'loop-a'), packFiles('loop-a', ['loop-b']))
    await writeTree(join(packsDir, 'loop-b'), packFiles('loop-b', ['loop-a']))
    const warns: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warns.push(args.map(String).join(' ')) })
    const registered: string[] = []
    const ctx = { tools: { register: (tool: { name: string }) => { registered.push(tool.name); return () => {} } }, inject: () => {} }
    await registerTools(ctx as never, { provider: 'p', model: 'm', packsDir } as never, join(repoRoot, 'packs'), join(repoRoot, 'guides'))
    expect(warn).toHaveBeenCalled()
    expect(warns.join('\n')).toContain('loop-a → loop-b → loop-a')
    // The plugin still works: every tool face registered over the looped set.
    expect(registered).toContain('doc_generate')
    expect(registered).toContain('doc_packs')
  })
})
