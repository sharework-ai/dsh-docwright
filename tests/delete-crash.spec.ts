import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, fetchPackUpdates } from '../src/client/api.ts'
import { checkPackUpdates } from '../src/pack-manage.ts'
import type { Pack } from '../src/pack.ts'

afterEach(() => { vi.unstubAllGlobals() })

/** Manifest-only pack stand-in with a packsDir origin (the managed lane). */
function managedPack(name: string): Pack {
  return { manifest: { name, version: '1.0.0' }, origin: { kind: 'packsDir', root: '/packs' } } as never as Pack
}

describe('checkPackUpdates with a just-deleted pack', () => {
  it('answers empty instead of dereferencing a missing managed entry', async () => {
    const fetchImpl = vi.fn()
    const rows = await checkPackUpdates({
      packs: new Map([['stay', managedPack('stay')]]),
      packsDir: '/packs',
      marketUrl: 'https://market.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }, 'deleted-pack')
    expect(rows).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('fetchPackUpdates over a 200 error envelope', () => {
  const envelope = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  it('throws the coded ApiError instead of leaking undefined rows', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => envelope({
      error: 'could not check "deleted-pack" against the pack market',
      code: 'marketUnreachable',
      params: { url: 'https://market.example' },
      detail: 'Cannot read properties of undefined',
    })))
    await expect(fetchPackUpdates('deleted-pack')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'marketUnreachable',
      message: 'could not check "deleted-pack" against the pack market',
    })
  })

  it('still resolves a normal 200 payload', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => envelope({ updates: [{ name: 'stay', localVersion: '1.0.0', onMarket: true, updateAvailable: false }] })))
    const rows = await fetchPackUpdates('stay')
    expect(rows).toEqual([{ name: 'stay', localVersion: '1.0.0', onMarket: true, updateAvailable: false }])
  })
})
