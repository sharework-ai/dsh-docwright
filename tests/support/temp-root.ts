import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * globalSetup half of the temp-dir containment (see tests/support/temp-fs.ts):
 * wipe `<tmpdir>/docwright-tests/` before every run so dirs left behind by a
 * killed or timed-out test process cannot accumulate across runs.
 */
export function setup(): void {
  const root = join(tmpdir(), 'docwright-tests')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
}
