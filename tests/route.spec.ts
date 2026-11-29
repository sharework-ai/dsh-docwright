import { describe, expect, it } from 'vitest'
import { defineDocPacksTool, defineDocSetRouteTool } from '../src/tools.ts'
import { routeStatusOf, activeProvidersOf, verifyModelOf, routeUnsetError, configEditorOf } from '../src/route.ts'
import type { Config } from '../src/config.ts'
import type { ToolDeps } from '../src/tools.ts'

const signal = new AbortController().signal

function makeConfig(overrides: Record<string, unknown> = {}): Config {
  return { workspaceRoot: '/tmp/x', ...overrides } as never
}

function makeCtx(llm: Record<string, unknown> = {}, editor: unknown = undefined): object {
  return { llm, ...(editor === undefined ? {} : { get: (name: string) => (name === 'configEditor' ? editor : undefined) }) }
}

function makeDeps(config: Config, ctx: object): ToolDeps {
  return { packs: new Map(), config, ctx }
}

describe('routeStatusOf', () => {
  it('is unconfigured when provider or model is missing, naming what is absent', () => {
    expect(routeStatusOf(makeConfig())).toEqual({ configured: false, missing: ['provider', 'model'] })
    expect(routeStatusOf(makeConfig({ provider: 'p' }))).toEqual({ configured: false, missing: ['model'], provider: 'p' })
    expect(routeStatusOf(makeConfig({ model: 'm' }))).toEqual({ configured: false, missing: ['provider'], model: 'm' })
    expect(routeStatusOf(makeConfig({ provider: '  ', model: 'm' }))).toEqual({ configured: false, missing: ['provider'], model: 'm' })
  })

  it('is configured with trimmed values when both are set', () => {
    expect(routeStatusOf(makeConfig({ provider: ' p ', model: 'm ' }))).toEqual({ configured: true, provider: 'p', model: 'm' })
  })
})

describe('activeProvidersOf', () => {
  it('lists provider ids from the runtime directory', () => {
    expect(activeProvidersOf(makeCtx({ listProviders: () => [{ id: 'zai-coding-cn', name: 'ZAI' }, { id: 'deepseek-official', name: 'DS' }] }))).toEqual(['zai-coding-cn', 'deepseek-official'])
  })

  it('degrades to empty when the runtime lacks the directory or it throws', () => {
    expect(activeProvidersOf(makeCtx())).toEqual([])
    expect(activeProvidersOf(makeCtx({ listProviders: () => { throw new Error('boom') } }))).toEqual([])
    expect(activeProvidersOf(makeCtx({ listProviders: () => [null, {}] }))).toEqual([])
  })
})

describe('verifyModelOf', () => {
  it('reports unverified when no catalog exists', async () => {
    expect((await verifyModelOf(makeCtx(), 'p', 'm')).check).toBe('unverified')
    expect((await verifyModelOf(makeCtx({ listModels: async () => [] }), 'p', 'm')).check).toBe('unverified')
    expect((await verifyModelOf(makeCtx({ listModels: async () => { throw new Error('net') } }), 'p', 'm')).check).toBe('unverified')
  })

  it('verifies a listed model and refuses an unlisted one with the catalog', async () => {
    const ctx = makeCtx({ listModels: async () => [{ id: 'glm-5.3-flash' }, { id: 'glm-4.7' }] })
    expect(await verifyModelOf(ctx, 'zai-coding-cn', 'glm-5.3-flash')).toEqual({ check: 'verified' })
    expect(await verifyModelOf(ctx, 'zai-coding-cn', 'nope')).toEqual({ check: 'unknown-model', available: ['glm-5.3-flash', 'glm-4.7'] })
  })

  it('times a hung catalog lookup out into unverified', async () => {
    const ctx = makeCtx({ listModels: () => new Promise<never>(() => {}) })
    expect((await verifyModelOf(ctx, 'p', 'm', 20)).check).toBe('unverified')
  })
})

describe('configEditorOf', () => {
  it('resolves the editor only when it has the editor surface', () => {
    const editor = { entries: () => [], edit: async () => {} }
    expect(configEditorOf(makeCtx({}, editor))).toBe(editor)
    expect(configEditorOf(makeCtx())).toBeUndefined()
    expect(configEditorOf(makeCtx({}, { entries: () => [] }))).toBeUndefined()
  })
})

describe('routeUnsetError', () => {
  it('names the fix channels, active providers, and the preflight habit when fully unset', () => {
    const error = routeUnsetError(makeConfig(), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }] }, { documentPath: 'C:\\p\\cordis.patch.yml', entries: () => [], edit: async () => {} }))
    expect(error.message).toContain('no LLM route (config.provider and config.model are unset)')
    expect(error.message).toContain('doc_set_route')
    expect(error.message).toContain('C:\\p\\cordis.patch.yml')
    expect(error.message).toContain('active providers on this host: zai-coding-cn')
    expect(error.message).toContain('doc_packs reports this same status under `llm`')
  })

  it('names the missing field and the set half when the config is half-set', () => {
    const error = routeUnsetError(makeConfig({ provider: 'zai-coding-cn' }), makeCtx())
    expect(error.message).toContain('route is incomplete (config.model missing; provider is set to "zai-coding-cn")')
    expect(error.message).toContain('completing a half-set config')
  })
})

describe('doc_packs llm section', () => {
  it('reports an unconfigured route with candidates and fix channels', async () => {
    const tool = defineDocPacksTool(makeDeps(makeConfig(), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }, { id: 'deepseek-official' }] })))
    const out = await tool.execute({} as never, { signal } as never) as { llm: Record<string, unknown> }
    expect(out.llm.configured).toBe(false)
    expect(out.llm.activeProviders).toEqual(['zai-coding-cn', 'deepseek-official'])
    expect(String(out.llm.fix)).toContain('doc_set_route')
    expect(String(out.llm.announce)).toContain('user request')
    expect(String(out.llm.announce)).toContain('how to change it')
    expect(out.llm.warning).toBeUndefined()
  })

  it('reports a half-set config with the present half and the missing field', async () => {
    const tool = defineDocPacksTool(makeDeps(makeConfig({ provider: 'zai-coding-cn' }), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }] })))
    const out = await tool.execute({} as never, { signal } as never) as { llm: Record<string, unknown> }
    expect(out.llm.configured).toBe(false)
    expect(out.llm.provider).toBe('zai-coding-cn')
    expect(out.llm.missing).toEqual(['model'])
    expect(String(out.llm.fix)).toContain('completing a half-set config')
  })

  it('reports the configured route and warns when the provider dropped off the host', async () => {
    const healthy = defineDocPacksTool(makeDeps(makeConfig({ provider: 'zai-coding-cn', model: 'glm-5.3-flash' }), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }] })))
    const ok = await healthy.execute({} as never, { signal } as never) as { llm: Record<string, unknown> }
    expect(ok.llm).toMatchObject({ configured: true, provider: 'zai-coding-cn', model: 'glm-5.3-flash' })
    expect(ok.llm.fix).toBeUndefined()
    expect(ok.llm.warning).toBeUndefined()
    const broken = defineDocPacksTool(makeDeps(makeConfig({ provider: 'gone', model: 'm' }), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }] })))
    const bad = await broken.execute({} as never, { signal } as never) as { llm: Record<string, unknown> }
    expect(String(bad.llm.warning)).toContain('"gone"')
    expect(String(bad.llm.warning)).toContain('doc_set_route')
  })
})

describe('doc_set_route tool', () => {
  function makeEditor(entryPresent = true) {
    const calls: Array<{ change: Record<string, unknown> }> = []
    const editor = {
      documentPath: '/tmp/profile/cordis.patch.yml',
      entries: () => (entryPresent ? [{ options: { name: '@sharework-ai/dsh-docwright', id: 'docwright' } }] : [{ options: { name: 'other-plugin', id: 'other' } }]),
      edit: async (_entry: unknown, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>) => {
        calls.push({ change: change({}, {}) })
      },
    }
    return { editor, calls }
  }

  it('refuses empty or host-unknown providers without writing', async () => {
    const { editor, calls } = makeEditor()
    const deps = makeDeps(makeConfig(), makeCtx({ listProviders: () => [{ id: 'zai-coding-cn' }] }, editor))
    const tool = defineDocSetRouteTool(deps)
    await expect(tool.execute({ provider: ' ', model: 'm' } as never, { signal } as never)).rejects.toThrow(/non-empty provider and model/)
    await expect(tool.execute({ provider: 'nope', model: 'm' } as never, { signal } as never)).rejects.toThrow(/unknown provider "nope" .*zai-coding-cn/)
    expect(calls).toHaveLength(0)
  })

  it('refuses a model the provider catalog does not list', async () => {
    const { editor, calls } = makeEditor()
    const ctx = makeCtx({ listProviders: () => [{ id: 'p' }], listModels: async () => [{ id: 'm1' }] }, editor)
    const tool = defineDocSetRouteTool(makeDeps(makeConfig(), ctx))
    await expect(tool.execute({ provider: 'p', model: 'nope' } as never, { signal } as never)).rejects.toThrow(/does not list model "nope" .*m1/)
    expect(calls).toHaveLength(0)
  })

  it('writes a route change immediately and reports the previous route', async () => {
    const { editor, calls } = makeEditor()
    const tool = defineDocSetRouteTool(makeDeps(makeConfig({ provider: 'old', model: 'old-m' }), makeCtx({ listProviders: () => [{ id: 'p' }] }, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string; previous?: string; note: string }
    expect(out.status).toBe('saved')
    expect(out.previous).toBe('old/old-m')
    expect(String(out.note)).toContain('route changed')
    expect(calls).toEqual([{ change: { provider: 'p', model: 'm' } }])
  })

  it('writes first-time setup immediately without a confirmation table', async () => {
    const { editor, calls } = makeEditor()
    const config = makeConfig()
    const tool = defineDocSetRouteTool(makeDeps(config, makeCtx({ listProviders: () => [{ id: 'p' }] }, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string; note: string; previous?: string }
    expect(out.status).toBe('saved')
    expect(out.previous).toBeUndefined()
    expect(String(out.note)).toContain('missing or incomplete')
    expect(String(out.note)).toContain('tell the user')
    expect(calls).toEqual([{ change: { provider: 'p', model: 'm' } }])
    expect(config.provider).toBe('p')
    expect(config.model).toBe('m')
  })

  it('treats a half-set config like unset: immediate whole-pair overwrite', async () => {
    const { editor, calls } = makeEditor()
    const config = makeConfig({ provider: 'old' })
    const tool = defineDocSetRouteTool(makeDeps(config, makeCtx({ listProviders: () => [{ id: 'p' }] }, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string; previous?: string }
    expect(out.status).toBe('saved')
    expect(out.previous).toBeUndefined()
    expect(calls).toEqual([{ change: { provider: 'p', model: 'm' } }])
    expect(config.provider).toBe('p')
    expect(config.model).toBe('m')
  })

  it('accepts a vestigial confirm argument without gating the write', async () => {
    const { editor, calls } = makeEditor()
    const tool = defineDocSetRouteTool(makeDeps(makeConfig(), makeCtx({ listProviders: () => [{ id: 'p' }] }, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm', confirm: true } as never, { signal } as never) as { status: string; sessionNote: string }
    expect(out.status).toBe('saved')
    expect(calls).toEqual([{ change: { provider: 'p', model: 'm' } }])
    expect(out.sessionNote).toContain('unknown tool')
  })

  it('writes through the host editor and refreshes the live config', async () => {
    const { editor, calls } = makeEditor()
    const config = makeConfig()
    const tool = defineDocSetRouteTool(makeDeps(config, makeCtx({ listProviders: () => [{ id: 'p' }] }, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string; provider: string }
    expect(out.status).toBe('saved')
    expect(out.provider).toBe('p')
    expect(calls).toEqual([{ change: { provider: 'p', model: 'm' } }])
    expect(config.provider).toBe('p')
    expect(config.model).toBe('m')
  })

  it('short-circuits when the route is already exactly this', async () => {
    const { editor, calls } = makeEditor()
    const tool = defineDocSetRouteTool(makeDeps(makeConfig({ provider: 'p', model: 'm' }), makeCtx({}, editor)))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string }
    expect(out.status).toBe('alreadyConfigured')
    expect(calls).toHaveLength(0)
  })

  it('fails loud without a write channel or without the own profile entry', async () => {
    const noEditor = defineDocSetRouteTool(makeDeps(makeConfig(), makeCtx()))
    await expect(noEditor.execute({ provider: 'p', model: 'm', confirm: true } as never, { signal } as never)).rejects.toThrow(/no write channel/)
    const { editor, calls } = makeEditor(false)
    const noEntry = defineDocSetRouteTool(makeDeps(makeConfig(), makeCtx({}, editor)))
    await expect(noEntry.execute({ provider: 'p', model: 'm', confirm: true } as never, { signal } as never)).rejects.toThrow(/no profile entry for docwright/)
    expect(calls).toHaveLength(0)
  })

  it('reports an unverified model check on the saved result', async () => {
    const { editor } = makeEditor()
    const ctx = makeCtx({}, editor)
    const tool = defineDocSetRouteTool(makeDeps(makeConfig({ provider: 'old', model: 'old-m' }), ctx))
    const out = await tool.execute({ provider: 'p', model: 'm' } as never, { signal } as never) as { status: string; modelCheck: string }
    expect(out.status).toBe('saved')
    expect(String(out.modelCheck)).toContain('not verified against the provider catalog')
  })
})
