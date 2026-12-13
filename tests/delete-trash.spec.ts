import { existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPacks } from '../src/pack-loader.ts'
import { deletePack, TRASH_KEEP } from '../src/pack-manage.ts'
import type { Pack } from '../src/pack.ts'

function writePack(dir: string, name: string, version: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name, version, description: 'd', languages: ['zh-CN'], scope: 'topic', consumes: [] }))
  writeFileSync(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }))
  mkdirSync(join(dir, 'rules'), { recursive: true })
  writeFileSync(join(dir, 'rules', 'zh-CN.json'), '[]')
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(join(dir, 'prompts', 'zh-CN.md'), '{{materials}}')
  mkdirSync(join(dir, 'templates'), { recursive: true })
  writeFileSync(join(dir, 'templates', 'zh-CN.hbs'), 'x')
  mkdirSync(join(dir, 'samples'), { recursive: true })
  writeFileSync(join(dir, 'samples', 'golden.json'), '{}')
}

function packOf(name: string, dir: string): Pack {
  return { manifest: { name, version: '1.0.0', languages: ['zh-CN'], consumes: [] }, origin: { kind: 'packsDir', root: dir } } as never as Pack
}

/** deletePack deps over a temp packsDir whose directory declares `name`. */
function depsFor(packsDir: string, name: string) {
  const packs = new Map([[name, packOf(name, packsDir)]])
  return {
    packs,
    builtinRoot: packsDir,
    packsDir,
    loadPacks: async () => loadPacks(packsDir, {}),
  }
}

describe('deletePack retires into .trash', () => {
  it('moves the pack directory into .trash and the pack stops loading', async () => {
    const packsDir = await mkdtemp(join(tmpdir(), 'dw-trash-'))
    writePack(join(packsDir, 'solo'), 'solo', '1.0.0')
    await deletePack(depsFor(packsDir, 'solo'), 'solo')
    expect(existsSync(join(packsDir, 'solo'))).toBe(false)
    const trashed = readdirSync(join(packsDir, '.trash')).filter(e => e.startsWith('solo-'))
    expect(trashed).toHaveLength(1)
    expect(existsSync(join(packsDir, '.trash', trashed[0]!, 'manifest.json'))).toBe(true)
    const reloaded = await loadPacks(packsDir, {})
    expect(reloaded.has('solo')).toBe(false)
  })

  it('a same-second re-delete replaces the same-name backup instead of failing', async () => {
    const packsDir = await mkdtemp(join(tmpdir(), 'dw-trash-'))
    for (const v of ['1.0.0', '2.0.0']) {
      writePack(join(packsDir, 'solo'), 'solo', v)
      await deletePack(depsFor(packsDir, 'solo'), 'solo')
    }
    const trashed = readdirSync(join(packsDir, '.trash')).filter(e => e.startsWith('solo-'))
    expect(trashed).toHaveLength(1)
  })

  it('keeps only the newest TRASH_KEEP copies per pack name', async () => {
    const packsDir = await mkdtemp(join(tmpdir(), 'dw-trash-'))
    const trashRoot = join(packsDir, '.trash')
    // Older backups as the delete lane would have left them, oldest first.
    for (let i = TRASH_KEEP + 2; i >= 1; i--) {
      writePack(join(trashRoot, `solo-2026-01-0${i}T00-00-00`), 'solo', `0.${i}.0`)
    }
    writePack(join(packsDir, 'solo'), 'solo', '9.0.0')
    await deletePack(depsFor(packsDir, 'solo'), 'solo')
    const trashed = readdirSync(trashRoot).filter(e => e.startsWith('solo-')).sort()
    expect(trashed).toHaveLength(TRASH_KEEP)
    // The fresh copy survived; the two oldest backups were pruned.
    expect(trashed.at(-1)).not.toContain('2026-01-0')
    expect(trashed[0]).toBe('solo-2026-01-04T00-00-00')
  })
})

describe('the loader ignores dot directories', () => {
  it('a retired .trash copy never loads or shadows', async () => {
    const packsDir = await mkdtemp(join(tmpdir(), 'dw-trash-'))
    writePack(join(packsDir, 'live'), 'live', '1.0.0')
    writePack(join(packsDir, '.trash', 'live-20260101T00-00-00'), 'live', '0.9.0')
    const packs = await loadPacks(packsDir, {})
    expect([...packs.keys()]).toEqual(['live'])
    expect(packs.get('live')?.manifest.version).toBe('1.0.0')
  })
})
