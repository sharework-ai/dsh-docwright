import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defineDocArtifactsTool } from '../src/tools.ts'

const signal = new AbortController().signal

async function makeDeps() {
  const ws = await mkdtemp(join(tmpdir(), 'docwright-artifacts-'))
  return { packs: new Map(), ws, ctx: {}, config: { workspaceRoot: ws, provider: 'p', model: 'm' } }
}

async function writeArtifact(dir: string, name: string, receipt: object | null, opts?: { markdown?: boolean }) {
  await writeFile(join(dir, name), JSON.stringify({ ok: true }))
  if (receipt !== null) await writeFile(join(dir, name.replace(/\.json$/, '') + '.receipt.json'), JSON.stringify(receipt))
  if (opts?.markdown) await writeFile(join(dir, name.replace(/\.json$/, '') + '.md'), '# rendered')
}

describe('doc_artifacts: topic artifact inventory', () => {
  it('lists artifacts with receipt standing, markdown, and installed-pack flag; excludes sidecars and subdirectories', async () => {
    const deps = await makeDeps()
    const out = join(deps.ws, 'topic-a', 'output')
    await mkdir(out, { recursive: true })
    await writeArtifact(out, 'RESUME-李明.json', { pack: 'resume', packVersion: '0.1.0', isValid: true, language: 'zh-CN', artifactHash: 'h1' }, { markdown: true })
    await writeArtifact(out, 'RESUME-陈静.json', { pack: 'resume', packVersion: '0.2.0', isValid: false, artifactHash: 'h2' })
    await writeArtifact(out, 'draft.json', null)
    // Sidecars and subdirectories never enter the listing (dedicated pair).
    await writeArtifact(out, 'side.json', { pack: 'x' })
    await mkdir(join(out, 'generate'), { recursive: true })
    await writeFile(join(out, 'generate', 'nested.json'), '{}')
    const result = await defineDocArtifactsTool(deps as never).execute({ dir: 'topic-a/output' } as never, { signal } as never)
    expect(result.dir).toBe('topic-a/output')
    expect(result.artifacts.map(r => r.artifact)).toEqual([
      join('topic-a', 'output', 'draft.json'),
      join('topic-a', 'output', 'RESUME-陈静.json'),
      join('topic-a', 'output', 'RESUME-李明.json'),
      join('topic-a', 'output', 'side.json'),
    ])
    const [draft, chen, li] = result.artifacts
    expect(chen).toMatchObject({ receipt: true, pack: 'resume', packVersion: '0.2.0', isValid: false, installed: false, artifactHash: 'h2' })
    expect(chen.markdown).toBeUndefined()
    expect(li).toMatchObject({
      receipt: true, pack: 'resume', packVersion: '0.1.0', isValid: true, installed: false,
      language: 'zh-CN', artifactHash: 'h1', markdown: join('topic-a', 'output', 'RESUME-李明.md'),
    })
    expect(draft).toEqual({ artifact: join('topic-a', 'output', 'draft.json'), receipt: false })
  })

  it('returns an empty list for a missing directory (absence is normal)', async () => {
    const deps = await makeDeps()
    const result = await defineDocArtifactsTool(deps as never).execute({ dir: 'no-such-topic/output' } as never, { signal } as never)
    expect(result.artifacts).toEqual([])
  })

  it('rejects paths escaping the workspace', async () => {
    const deps = await makeDeps()
    await expect(defineDocArtifactsTool(deps as never).execute({ dir: '../outside' } as never, { signal } as never)).rejects.toThrow()
  })
})
