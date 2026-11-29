import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { defineDocGenerateTool, defineDocValidateTool } from '../src/tools.ts'
import { loadPacks } from '../src/pack-loader.ts'
import { overlayWorkspaceTier } from '../src/pack-sources.ts'
import { createRuleEngine } from '../src/rule-engine.ts'
import { readMaterialEntries } from '../src/materials.ts'
import { seedContext, signal } from './support.ts'

const packsRoot = fileURLToPath(new URL('../packs', import.meta.url))

async function makeDeps() {
  const packs = await loadPacks(packsRoot, {})
  const pack = packs.get('cosmic-plan')!
  return {
    packs,
    config: {
      provider: 'deepseek',
      model: 'test-model',
      workspaceRoot: await mkdtemp(join(tmpdir(), 'docwright-review-')),
      maxIterations: 3,
      promptTokenBudget: 60_000,
    } as never,
    ctx: {
      llm: {
        stream: async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: JSON.stringify(pack.goldenSample) }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(pack.goldenSample) } }
          yield { type: 'finish', reason: 'stop' }
        },
      },
    },
  }
}

describe('scalar params wrapped in {"value": ...} — the wrapper hint (real-session finding)', () => {
  it('names the wrapper and shows the bare-value shape instead of [object Object]', async () => {
    const deps = await makeDeps()
    await seedContext(deps)
    // cfpPerSubProc is a NUMBER param; the model habitually wraps it.
    const call = defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: ['#!inline\nx'], language: 'zh-CN', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 }, cfpPerSubProc: { value: 2.5 } }, confirm: true, artifactName: 'p' } as never, { signal } as never)
    await expect(call).rejects.toThrow(/must be a number.*the object \{"value":2\.5\}/s)
    await expect(call).rejects.toThrow(/scalar params take the BARE value \(\{"cfpPerSubProc": <number>\}\)/)
  })
})

describe('function-rule crash names the pack copy (real-session finding)', () => {
  it('fails loud with pack name, version, loaded dir, and the stale-copy fix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'docwright-crash-'))
    const dir = join(root, 'crash-pack')
    await mkdir(join(dir, 'rules'), { recursive: true })
    await mkdir(join(dir, 'prompts'), { recursive: true })
    await mkdir(join(dir, 'templates'), { recursive: true })
    await mkdir(join(dir, 'samples'), { recursive: true })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ name: 'crash-pack', version: '1.0.0', description: { en: 'crash fixture', zh: '崩溃夹具' }, languages: ['en-US'], consumes: [], params: {} }))
    await writeFile(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }))
    await writeFile(join(dir, 'rules', 'en-US.json'), '[]')
    await writeFile(join(dir, 'prompts', 'en-US.md'), 'x {{materials}}')
    await writeFile(join(dir, 'templates', 'en-US.hbs'), 'x')
    await writeFile(join(dir, 'samples', 'golden.json'), JSON.stringify({}))
    await writeFile(join(dir, 'rules', 'functions.js'), "export const rules = [{ id: 'crash/boom', severity: 'error', suggestion: 'unreachable: the rule crashes first', check() { throw new Error('arr is not defined') } }]\n")
    const packs = await loadPacks(root, {})
    const pack = packs.get('crash-pack')!
    const engine = createRuleEngine(pack, 'en-US')
    expect(() => engine({})).toThrow(new RegExp(`rule crash/boom crashed in pack "crash-pack" v1\\.0\\.0 \\(loaded from .*crash-pack\\): arr is not defined`))
    expect(() => engine({})).toThrow(/not an artifact defect/)
    expect(() => engine({})).toThrow(/stale or corrupt/)
  })
})

describe('material-not-readable error names the workspace boundary', () => {
  it('lists the workspace root and the copy-in hint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'docwright-mat-'))
    const bases = [join(root, 'input')]
    const call = readMaterialEntries(['requirement.md'], root, bases)
    await expect(call).rejects.toThrow(/material not readable: requirement\.md/)
    await expect(call).rejects.toThrow(new RegExp(`refs resolve inside the session workspace only \\(${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`))
    await expect(call).rejects.toThrow(/if the file lives in another workspace or directory, either open the session in that workspace or copy it/)
  })
})

describe('pendingConfirmation materials row (real-session finding)', () => {
  it('shows WHICH input documents the chain anchors to, with resolved paths', async () => {
    const deps = await makeDeps()
    const root = (deps.config as { workspaceRoot: string }).workspaceRoot
    await mkdir(join(root, 'input'), { recursive: true })
    await writeFile(join(root, 'input', 'requirement.md'), '# 需求说明：示例功能\n\n预估功能点规模：约 60 CFP。', 'utf8')
    await seedContext(deps)
    // policy strict gates on any table; the gate must include the materials row.
    const out = await defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: ['requirement.md'], language: 'zh-CN', upstream: ['context/context.json'], confirmPolicy: 'strict' } as never, { signal } as never) as { pendingConfirmation: boolean; paramTable: { name: string; value?: unknown }[] }
    expect(out.pendingConfirmation).toBe(true)
    const materialsRow = out.paramTable.find(r => r.name === 'materials')
    expect(materialsRow).toBeDefined()
    expect(JSON.stringify(materialsRow!.value)).toContain('requirement.md (→')
  })

  it('omits the row when the call has no materials', async () => {
    const deps = await makeDeps()
    await seedContext(deps)
    const out = await defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: [], language: 'zh-CN', upstream: ['context/context.json'], confirmPolicy: 'strict' } as never, { signal } as never) as { pendingConfirmation: boolean; paramTable: { name: string }[] }
    expect(out.pendingConfirmation).toBe(true)
    expect(out.paramTable.some(r => r.name === 'materials')).toBe(false)
  })
})

describe('ruleset-content staleness in doc_validate (same version, different content)', () => {
  async function generateOnce() {
    const deps = await makeDeps()
    const root = (deps.config as { workspaceRoot: string }).workspaceRoot
    await seedContext(deps)
    await defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: ['#!inline\nx'], language: 'zh-CN', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 } }, confirm: true, artifactName: 'rs' } as never, { signal } as never)
    return { deps, root }
  }

  it('reports rulesetStale=false for an artifact of the installed pack', async () => {
    const { deps, root } = await generateOnce()
    const out = await defineDocValidateTool(deps).execute({ artifactPath: 'topic-a/output/rs.json', pack: 'cosmic-plan', upstream: ['context/context.json'] } as never, { signal } as never) as { rulesetStale: boolean | null }
    expect(out.rulesetStale).toBe(false)
    void root
  })

  it('reports rulesetStale=true when the receipt carries another snapshot under the same version', async () => {
    const { deps, root } = await generateOnce()
    const path = join(root, 'topic-a', 'output', 'rs.receipt.json')
    const receipt = JSON.parse(await readFile(path, 'utf8')) as { rulesetSnapshot: { functionsSourceHash: string } }
    receipt.rulesetSnapshot.functionsSourceHash = 'deadbeef'
    await writeFile(path, JSON.stringify(receipt), 'utf8')
    const out = await defineDocValidateTool(deps).execute({ artifactPath: 'topic-a/output/rs.json', pack: 'cosmic-plan', upstream: ['context/context.json'] } as never, { signal } as never) as { rulesetStale: boolean | null }
    expect(out.rulesetStale).toBe(true)
  })

  it('reports rulesetStale=null when no sidecar receipt exists', async () => {
    const { deps, root } = await generateOnce()
    const { rm } = await import('node:fs/promises')
    await rm(join(root, 'topic-a', 'output', 'rs.receipt.json'))
    // No sidecar = no as-run params either; supply the required budget explicitly.
    const out = await defineDocValidateTool(deps).execute({ artifactPath: 'topic-a/output/rs.json', pack: 'cosmic-plan', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 } } } as never, { signal } as never) as { rulesetStale: boolean | null }
    expect(out.rulesetStale).toBe(null)
  })
})

describe('reuse refuses a receipt whose ruleset snapshot differs from the installed pack', () => {
  it('rebuilds instead of reusing when the receipt snapshot was tampered', async () => {
    const deps = await makeDeps()
    const root = (deps.config as { workspaceRoot: string }).workspaceRoot
    await seedContext(deps)
    const args = { pack: 'cosmic-plan', topic: 'topic-a', materials: ['#!inline\nx'], language: 'zh-CN', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 } }, confirm: true } as never
    await defineDocGenerateTool(deps).execute(args, { signal } as never)
    const files = await readFile(join(root, 'topic-a', 'output'), 'utf8').catch(() => undefined)
    void files
    // Find the engine-named plan artifact (PLAN-<topicNo>).
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(join(root, 'topic-a', 'output'))
    const base = entries.find(n => n.endsWith('.json') && !n.endsWith('.receipt.json'))!
    const receiptPath = join(root, 'topic-a', 'output', base.replace(/\.json$/, '.receipt.json'))
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as { rulesetSnapshot: { functionsSourceHash: string } }
    receipt.rulesetSnapshot.functionsSourceHash = 'deadbeef'
    await writeFile(receiptPath, JSON.stringify(receipt), 'utf8')
    const second = await defineDocGenerateTool(deps).execute(args, { signal } as never) as { reused?: boolean }
    expect(second.reused).toBeUndefined()
  })

  it('rebuilds instead of reusing when the call language differs from the receipt ruleset', async () => {
    const deps = await makeDeps()
    const root = (deps.config as { workspaceRoot: string }).workspaceRoot
    await seedContext(deps)
    await defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: ['#!inline\nx'], language: 'zh-CN', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 } }, confirm: true } as never, { signal } as never)
    const second = await defineDocGenerateTool(deps).execute({ pack: 'cosmic-plan', topic: 'topic-a', materials: ['#!inline\nx'], language: 'en-US', upstream: ['context/context.json'], params: { cfpTotal: { value: 70, downFactor: 0.9, upFactor: 1.2 } }, confirm: true } as never, { signal } as never) as { reused?: boolean }
    expect(second.reused).toBeUndefined()
  })
})

describe('workspace overlay shadow records', () => {
  function writePackSync(fs: typeof import('node:fs'), packsRoot: string, name: string, version = '0.1.0'): void {
    const dir = join(packsRoot, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name, version, description: { en: `${name} fixture`, zh: `${name} 夹具` }, languages: ['en-US'], consumes: [], params: {} }))
    fs.writeFileSync(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }))
    fs.mkdirSync(join(dir, 'rules'), { recursive: true })
    fs.writeFileSync(join(dir, 'rules', 'en-US.json'), '[]')
    fs.mkdirSync(join(dir, 'prompts'), { recursive: true })
    fs.writeFileSync(join(dir, 'prompts', 'en-US.md'), 'x {{materials}}')
    fs.mkdirSync(join(dir, 'templates'), { recursive: true })
    fs.writeFileSync(join(dir, 'templates', 'en-US.hbs'), 'x')
    fs.mkdirSync(join(dir, 'samples'), { recursive: true })
    fs.writeFileSync(join(dir, 'samples', 'golden.json'), JSON.stringify({}))
  }

  it('does not record a shadowed copy when both tiers load the SAME directory', async () => {
    const { default: fs } = await import('node:fs')
    const root = await mkdtemp(join(tmpdir(), 'docwright-shadow-'))
    const same = join(root, 'anywhere', '.docwright', 'packs')
    writePackSync(fs, same, 'twin', '1.0.0')
    const base = await loadPacks(same, {})
    const { packs, shadowed } = await overlayWorkspaceTier(base, join(root, 'anywhere'), false, 'allow')
    expect(packs.get('twin')!.manifest.version).toBe('1.0.0')
    expect(shadowed).toHaveLength(0)
  })

  it('records contentMatchesActive=false when same-version copies differ in content', async () => {
    const { default: fs } = await import('node:fs')
    const root = await mkdtemp(join(tmpdir(), 'docwright-shadow-'))
    writePackSync(fs, join(root, 'base'), 'forked', '1.0.0')
    writePackSync(fs, join(root, 'ws', '.docwright', 'packs'), 'forked', '1.0.0')
    // Diverge the workspace copy's RULES content under the same version.
    await writeFile(join(root, 'ws', '.docwright', 'packs', 'forked', 'rules', 'en-US.json'), JSON.stringify([{ id: 'forked/extra', severity: 'warning', given: '$', field: 'x', kind: 'minLength', min: 1, suggestion: 'keep x at least one char' }]), 'utf8')
    const base = await loadPacks(join(root, 'base'), {})
    const { shadowed } = await overlayWorkspaceTier(base, join(root, 'ws'), false, 'allow')
    expect(shadowed).toHaveLength(1)
    expect(shadowed[0]!.version).toBe('1.0.0')
    expect(shadowed[0]!.activeVersion).toBe('1.0.0')
    expect(shadowed[0]!.contentMatchesActive).toBe(false)
  })

  it('records contentMatchesActive=true when same-version copies have identical content', async () => {
    const { default: fs } = await import('node:fs')
    const root = await mkdtemp(join(tmpdir(), 'docwright-shadow-'))
    writePackSync(fs, join(root, 'base'), 'identical', '1.0.0')
    writePackSync(fs, join(root, 'ws', '.docwright', 'packs'), 'identical', '1.0.0')
    const base = await loadPacks(join(root, 'base'), {})
    const { shadowed } = await overlayWorkspaceTier(base, join(root, 'ws'), false, 'allow')
    expect(shadowed).toHaveLength(1)
    expect(shadowed[0]!.contentMatchesActive).toBe(true)
  })
})
