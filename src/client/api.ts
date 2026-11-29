/**
 * docwright params UI — host RPC client. Same-origin fetches against the
 * plugin's exact routes (src/http.ts); the host gate (login + Host/Origin
 * fence) applies to every call, so no extra auth handling lives here.
 *
 * Error envelope: `{ error, code?, params?, detail? }` (src/coded-error.ts).
 * The raw English sentence stays on `message`; `code`+`params` key the
 * locale catalog in locales.ts so the UI renders the same problem+cause+fix
 * in the user's language; unknown codes degrade to the raw message.
 */
import type { LocalizedText } from '../description.ts'

export class ApiError extends Error {
  readonly code?: string
  readonly params?: Readonly<Record<string, string | number>>
  readonly detail?: string

  constructor(message: string, coded: { code?: string; params?: Readonly<Record<string, string | number>>; detail?: string } = {}) {
    super(message)
    this.name = 'ApiError'
    if (coded.code !== undefined) this.code = coded.code
    if (coded.params !== undefined) this.params = coded.params
    if (coded.detail !== undefined) this.detail = coded.detail
  }
}

export interface UiParamDeclaration {
  pack: string
  name: string
  type: string
  description: LocalizedText
  default: unknown
  required: boolean
  confirm: boolean
  overridable: boolean
  extractable: boolean
  enumValues?: readonly (number | string | boolean)[]
  min?: number
  max?: number
  role: 'source' | 'shadowed'
  shadowedBy?: string
}

export interface UiPackEntry {
  name: string
  version: string
  /** Author display name from the manifest (market metadata); absent when undeclared. */
  author?: string
  description: LocalizedText
  scope: 'workspace' | 'topic'
  consumes: readonly string[]
  paramDriftPolicy?: string
  origin: { kind: 'builtin' | 'packsDir' | 'extraPacksDir' | 'workspace'; root: string }
  params: readonly UiParamDeclaration[]
}

/** A same-name pack that lost a cross-root clash (the winning card renders it). */
export interface UiShadowedCopy {
  name: string
  origin: UiPackEntry['origin']
  dir: string
  version: string
  activeOrigin: UiPackEntry['origin']
  activeDir: string
  activeVersion: string
}

export interface UiParamGroup {
  name: string
  sources: readonly string[]
  declarations: readonly UiParamDeclaration[]
}

export interface UiConfigEntry {
  key: string
  type: string
  description?: LocalizedText
  value?: unknown
  default?: unknown
  origin: 'default' | 'configured'
  choices?: readonly (number | string | boolean)[]
}

export interface ParamsPayload {
  packs: readonly UiPackEntry[]
  groups: readonly UiParamGroup[]
  config: readonly UiConfigEntry[]
  /** Config's disabledPacks array — the enable/disable toggles read it. */
  disabledPacks?: readonly string[]
  /** Same-name copies that lost a cross-root clash, keyed display on the winning card. */
  shadowedPacks?: readonly UiShadowedCopy[]
  /** Consumes cycles among the loaded packs (head repeated at the end) — the pack graph draws them red. */
  cycles?: readonly (readonly string[])[]
}

async function parse<T>(response: Response): Promise<T> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ApiError(`docwright: the server answered HTTP ${response.status} with a non-JSON body; is the docwright plugin loaded?`)
  }
  if (!response.ok) {
    const envelope = body as { error?: unknown; code?: unknown; params?: unknown; detail?: unknown }
    const message = typeof envelope.error === 'string' && envelope.error.length > 0 ? envelope.error : `docwright request failed with HTTP ${response.status}`
    const coded: { code?: string; params?: Readonly<Record<string, string | number>>; detail?: string } = {}
    if (typeof envelope.code === 'string') coded.code = envelope.code
    if (typeof envelope.params === 'object' && envelope.params !== null) coded.params = envelope.params as Readonly<Record<string, string | number>>
    if (typeof envelope.detail === 'string') coded.detail = envelope.detail
    throw new ApiError(message, coded)
  }
  // A 200 can still carry the error envelope (the pack-updates lane answers
  // `marketUnreachable` as 200 BY DESIGN so the card renders it inline —
  // docs at the route). Treat it as the failure it is; letting it through
  // handed `undefined` payload fields to callers and crashed the section
  // (delete a pack, then its card's update check → "rows is not iterable").
  const okEnvelope = body as { error?: unknown; code?: unknown; params?: unknown; detail?: unknown }
  if (okEnvelope.error !== undefined && (typeof okEnvelope.error !== 'object' || okEnvelope.error === null)) {
    const coded: { code?: string; params?: Readonly<Record<string, string | number>>; detail?: string } = {}
    if (typeof okEnvelope.code === 'string') coded.code = okEnvelope.code
    if (typeof okEnvelope.params === 'object' && okEnvelope.params !== null) coded.params = okEnvelope.params as Readonly<Record<string, string | number>>
    if (typeof okEnvelope.detail === 'string') coded.detail = okEnvelope.detail
    throw new ApiError(typeof okEnvelope.error === 'string' ? okEnvelope.error : String(okEnvelope.error), coded)
  }
  return body as T
}

/** Fetch the params catalog (packs, aggregation groups, config provenance). */
export async function fetchParams(): Promise<ParamsPayload> {
  return parse<ParamsPayload>(await fetch('/api/docwright/params', { headers: { accept: 'application/json' } }))
}

/** Merge a Config patch through the host settings service (server-proxied). */
export async function saveConfigPatch(patch: Record<string, unknown>): Promise<void> {
  await parse(await fetch('/api/docwright/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ patch }),
  }))
}

/** Set one pack param default in its manifest (server re-validates at load strength). `origin` echoes the card's rendered pack origin — a mismatch (a same-name copy changed the resolution in between) refuses the write. */
export async function savePackParam(pack: string, param: string, value: unknown, origin?: { kind: string; root: string }): Promise<void> {
  await parse(await fetch('/api/docwright/pack-param', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack, param, value, ...(origin !== undefined ? { origin } : {}) }),
  }))
}

/** One packsDir pack's standing against the pack market. */
export interface UiPackUpdate {
  name: string
  localVersion: string
  /** False when the market has no pack under this name. */
  onMarket: boolean
  marketVersion?: string
  updateAvailable: boolean
  /** Publisher org — the qualified identity is org/name@version; absent on old markets. */
  org?: string
  /** Author display name from the market row; absent on old markets. */
  author?: string
}

/** Version standing of the managed packs; `pack` scopes the check to one
 * card (the check is per-card in the UI). One server-side market fetch. */
export async function fetchPackUpdates(pack?: string): Promise<readonly UiPackUpdate[]> {
  const suffix = pack !== undefined ? `?pack=${encodeURIComponent(pack)}` : ''
  const body = await parse<{ updates: readonly UiPackUpdate[] }>(await fetch(`/api/docwright/pack-updates${suffix}`, { headers: { accept: 'application/json' } }))
  return body.updates
}

/** Update one managed pack from the market (verified download, atomic swap). */
export async function updateManagedPack(pack: string, force = false): Promise<string> {
  const body = await parse<{ ok: true; version: string }>(await fetch('/api/docwright/pack-update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack, force }),
  }))
  return body.version
}

/** Delete one managed pack (its packsDir directory; restores a same-name builtin override if any). `force` bypasses the in-use guard (the UI sends it from the second confirm click, which named the consumers). */
export async function deleteManagedPack(pack: string, force = false): Promise<void> {
  await parse(await fetch('/api/docwright/pack-delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack, force }),
  }))
}

/** Toggle one pack's enabled state (docs/designs/pack-load-dirs.md). The server guards suite members (disable the suite instead) and in-use packs (force names the consumers). Returns the persisted array. */
export async function setPackDisabled(pack: string, disabled: boolean, force = false): Promise<readonly string[]> {
  const body = await parse<{ disabled: readonly string[] }>(await fetch('/api/docwright/pack-disabled', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack, disabled, force }),
  }))
  return body.disabled
}

/** One suite member's local-vs-market standing. */
export interface UiSuiteMember {
  name: string
  localVersion?: string
  marketVersion?: string
  missing: boolean
  updateAvailable: boolean
}

/** One market suite projected onto the local packsDir. */
export interface UiSuiteStatus {
  name: string
  version: string
  description: LocalizedText
  tags: string[]
  /** Publisher org — the qualified identity is org/suite-name; empty on old markets. */
  org?: string
  members: readonly UiSuiteMember[]
  incomplete: boolean
  /** True when every member's only copy is the plugin's builtin tier — the
   * suite lanes cannot reach it, so the card shows a builtin note instead of
   * the install hint. */
  builtinOnly: boolean
  updateAvailable: boolean
}

/** Suite standing for the Suites tab: the market's suite list with each
 * member's local placement. An empty array means the market has no suites
 * (or does not support them) — a one-line note, never an error. */
export async function fetchSuiteStatus(): Promise<readonly UiSuiteStatus[]> {
  const body = await parse<{ suites: readonly UiSuiteStatus[] }>(await fetch('/api/docwright/suites', { headers: { accept: 'application/json' } }))
  return body.suites
}

/** Update a suite: refresh each outdated member to its market version. `force`
 * answers the server's aggregated compat-break gate (consumers below a
 * member's compat floor) after the user confirmed the warning. */
export async function updateSuite(suite: string, force = false): Promise<{ updated: readonly { name: string; version: string }[]; unchanged: readonly string[]; missing: readonly string[] }> {
  return parse(await fetch('/api/docwright/suite-update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ suite, force }),
  }))
}

/** Delete a suite's installed members — all of them. Members with consumers
 * outside the suite need force (the UI's force checkbox after the warning
 * named those consumers). */
export async function deleteSuite(suite: string, force = false): Promise<{ deleted: readonly string[] }> {
  return parse(await fetch('/api/docwright/suite-delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ suite, force }),
  }))
}

/** One landed market-install outcome (pack-manage.ts InstallOutcome). */
export interface UiInstallOutcome {
  name: string
  version: string
  dest: string
  /** True when the pack replaced an existing packsDir directory. */
  existed: boolean
  /** True when the market version was already installed and nothing was written. */
  unchanged?: boolean
}

/** Install one pack (with its consumed closure) from the market into packsDir. */
export async function installMarketPack(pack: string): Promise<readonly UiInstallOutcome[]> {
  const body = await parse<{ ok: true; installed: readonly UiInstallOutcome[] }>(await fetch('/api/docwright/pack-install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pack }),
  }))
  return body.installed
}

/** Install every suite member from the market into packsDir. */
export async function installMarketSuite(suite: string): Promise<readonly UiInstallOutcome[]> {
  const body = await parse<{ ok: true; installed: readonly UiInstallOutcome[] }>(await fetch('/api/docwright/suite-install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ suite }),
  }))
  return body.installed
}
