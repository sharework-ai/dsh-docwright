import { rmSync } from 'node:fs'
import { afterAll, vi } from 'vitest'

/**
 * Keep test temp dirs out of the shared /tmp root (2026-11-25 CPU storm:
 * ~84k leaked docwright-* dirs made the client-hmr poller stat-walk /tmp
 * forever). Every `mkdtemp` from `node:fs/promises` — in specs and in the
 * engine under test alike — lands inside `<tmpdir>/docwright-tests/`, and
 * the whole set is removed when each spec file finishes. Specs using the
 * sync `node:fs` variant are converted to this path by hand (only two).
 *
 * `tests/support/temp-root.ts` (globalSetup) wipes the fixed root before
 * every run, which self-heals dirs left by a killed process; afterAll is
 * the per-file path that keeps a completed run clean.
 */
const state = vi.hoisted(() => ({ dirs: [] as string[] }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const [{ mkdtemp, ...rest }, { basename, isAbsolute, join }, { tmpdir }] = await Promise.all([
    importOriginal<typeof import('node:fs/promises')>(),
    import('node:path'),
    import('node:os'),
  ])
  const root = join(tmpdir(), 'docwright-tests')
  const wrappedMkdtemp = (async (prefix: string, options?: Parameters<typeof mkdtemp>[1]) => {
    // Callers pass absolute prefixes (`join(tmpdir(), 'docwright-x-')`);
    // keep only the last segment so the dir lands under the fixed root.
    const base = isAbsolute(prefix) ? basename(prefix) : prefix
    const dir = await mkdtemp(join(root, base), options)
    state.dirs.push(dir)
    return dir
  }) as typeof mkdtemp
  const patched = { ...rest, mkdtemp: wrappedMkdtemp }
  return { ...patched, default: patched }
})

afterAll(() => {
  for (const dir of state.dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
