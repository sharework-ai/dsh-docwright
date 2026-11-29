import type { Config } from './config.ts'
import type { ConfigEditorLike } from './params-writes.ts'

/**
 * The LLM route is the one piece of deployment state every generation needs
 * (doc_generate is a model call), yet it is also the state a fresh install
 * lacks — the real-world failure mode is a user asking for a document on a
 * machine where provider/model were never configured, and an agent that
 * cannot answer "which provider, which file, what values". Everything in
 * this module turns that dead end into a self-service path: the doc_packs
 * `llm` section reports the state BEFORE the first generate (preflight, not
 * postmortem), the unset-route error names every fix channel, and the
 * doc_set_route tool writes the profile patch through the HOST config
 * editor — the same trusted channel the settings panel uses — so no agent
 * ever has to hand-edit YAML outside the workspace or trigger a scary
 * sandbox escalation to get a route working.
 */

/** Whether docwright can generate at all (provider + model both set). */
export interface RouteStatus {
  readonly configured: boolean
  readonly provider?: string
  readonly model?: string
}

/** Read the effective route from config; trimming guards copy-paste whitespace. */
export function routeStatusOf(config: Config): RouteStatus {
  const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  return provider.length > 0 && model.length > 0
    ? { configured: true, provider, model }
    : { configured: false }
}

/**
 * Provider route ids active on this host, best-effort ([] when the runtime
 * does not expose the directory — an old host or a unit-test ctx). A route
 * is only worth proposing if the host can serve it, so the doc_set_route
 * gate validates against this list and the doc_packs `llm` section shows it
 * as the candidate set.
 */
export function activeProvidersOf(ctx: object): string[] {
  const llm = (ctx as { llm?: { listProviders?: () => readonly unknown[] } } | undefined)?.llm
  if (llm?.listProviders === undefined) return []
  try {
    return llm.listProviders()
      .map(p => (p as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  } catch {
    return []
  }
}

export type ModelCheck = 'verified' | 'unknown-model' | 'unverified'

/**
 * Best-effort check that the provider serves the model, bounded by a hard
 * timeout (the catalog lookup may hit the network; a slow endpoint must not
 * stall a route setup). `unknown-model` is a loud refusal — a wrong model
 * name otherwise surfaces only as a failed (possibly billed) generation.
 * `unverified` means the host has no catalog for this provider; the first
 * generation fails loud if the name is wrong, so setup proceeds with a note.
 */
export async function verifyModelOf(ctx: object, provider: string, model: string, timeoutMs = 8_000): Promise<{ check: ModelCheck; available?: readonly string[] }> {
  const llm = (ctx as { llm?: { listModels?: (provider: string) => Promise<readonly unknown[]> } } | undefined)?.llm
  if (llm?.listModels === undefined) return { check: 'unverified' }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const models = await Promise.race([
      llm.listModels(provider),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('model catalog lookup timed out')), timeoutMs)
      }),
    ])
    const ids = models
      .map(m => (m as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (ids.length === 0) return { check: 'unverified' }
    return ids.includes(model) ? { check: 'verified' } : { check: 'unknown-model', available: ids }
  } catch {
    return { check: 'unverified' }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The host config editor, when this deployment exposes profile patch editing
 * (the desktop/web app does; a bare headless host may not). Undefined means
 * doc_set_route has no write channel and falls back to manual guidance.
 */
export function configEditorOf(ctx: object): ConfigEditorLike | undefined {
  const carrier = (ctx ?? {}) as { get?: (name: string) => unknown }
  const editor = carrier.get?.('configEditor') as ConfigEditorLike | undefined
  if (editor === undefined || typeof editor.edit !== 'function' || typeof editor.entries !== 'function') return undefined
  return editor
}

/** The profile patch file the host editor writes (when the editor reveals it). */
export function patchPathOf(ctx: object): string | undefined {
  const path = (configEditorOf(ctx) as { documentPath?: unknown } | undefined)?.documentPath
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

/** Truncate a long model catalog for an error line; truncation is declared. */
export function catalogPreview(ids: readonly string[], max = 8): string {
  const shown = ids.slice(0, max).join(', ')
  return ids.length > max ? `${shown}, … (+${ids.length - max} more)` : shown
}

/**
 * The unset-route error for doc_generate: self-sufficient remediation —
 * every fix channel, the candidate providers this host actually serves, and
 * the preflight habit (check doc_packs' `llm` section BEFORE the first
 * generate) that keeps the user ahead of any change instead of startled by
 * one. Kept as a plain Error: tool errors are model-facing copy. The gate
 * story matches doc_set_route: first-time setup writes immediately (the
 * model informs the user afterwards), only route CHANGES confirm first.
 */
export function routeUnsetError(config: Config, ctx: object): Error {
  const providers = activeProvidersOf(ctx)
  const patch = patchPathOf(ctx)
  const parts = [
    'docwright has no LLM route (config.provider / config.model unset) — doc_generate cannot run (cause: every generation is a model call, so provider and model must be configured first',
    'fix: call doc_set_route { provider, model } — with no route configured yet it writes immediately (first-time setup needs no confirmation; tell the user afterwards which provider/model you set); changing an existing route shows a confirmation table first; alternatives: the user sets provider/model in the Docwright settings panel, or config.provider/config.model is added to the profile patch' + (patch === undefined ? '' : ` (${patch})`),
    providers.length > 0 ? `active providers on this host: ${providers.join(', ')}` : '',
    'preflight: doc_packs reports this same status under `llm` — check it BEFORE the first generate so the route is settled as part of the flow instead of failing mid-task',
  ]
  return new Error(`${parts.filter(p => p.length > 0).join('; ')})`)
}
