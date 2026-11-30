/**
 * packsDir pack management for the params UI: version check against the pack
 * market, update (download → verify → atomic swap → in-place reload), and
 * delete. Managed packs are the Config.packsDir contents; builtin packs ship
 * inside the plugin package and are refused here.
 *
 * Security posture: the client passes pack NAMES, never paths. Every
 * directory is resolved server-side by scanning the packsDir root and
 * matching manifest.json names, so a crafted name cannot address a path
 * outside the root (readdir entries cannot contain path separators). The
 * update channel verifies the tarball against the market index three ways —
 * tarball sha256, archive manifest name, extracted content hash — before
 * anything lands in the packsDir (the install.mjs recipe, byte-for-byte the
 * same dirHash so the two clients agree on one number).
 *
 * The update fetch is plain HTTPS to the market; a deployment that hosts its
 * own market points config.marketUrl elsewhere. A fetch that fails (offline,
 * unreachable host) fails the check/update without touching disk.
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { Dirent } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { CodedError } from './coded-error.ts'
import { detectConsumesCycles, formatConsumesCycle } from './pack-graph.ts'
import { writeTarballEntries } from './pack-zip.ts'
import { scanManifestVersions, workspacePackRoots } from './pack-sources.ts'
import type { Pack } from './pack.ts'

/** The market this plugin's pack lane is published to (config.marketUrl default). */
export const DEFAULT_MARKET_URL = 'https://dm.shrwk.com'

export function marketUrlOf(config: { marketUrl?: string }): string {
  return config.marketUrl !== undefined && config.marketUrl.length > 0 ? config.marketUrl : DEFAULT_MARKET_URL
}

/** One packsDir pack's standing against the market (GET /api/docwright/pack-updates row). */
export interface PackUpdateStatus {
  readonly name: string
  readonly localVersion: string
  /** False when the market has no pack under this name. */
  readonly onMarket: boolean
  /** Absent when the market has no pack under this name. */
  readonly marketVersion?: string
  readonly updateAvailable: boolean
  /** Publisher org (the market's qualified identity is org/name@version); absent locally or on old markets. */
  readonly org?: string
  /** Author display name, from the market row; absent on old markets. */
  readonly author?: string
}

/**
 * Index rows keyed by manifest name. A market that lists the same name twice
 * has no stable install/update target — the collision fails loud here
 * instead of a Map silently keeping the later row (defense for a market that
 * may someday open code reuse across orgs; today's market PK already
 * prevents it).
 */
function indexByName(index: MarketIndex): Map<string, MarketIndexEntry> {
  const byName = new Map<string, MarketIndexEntry>()
  for (const entry of index.packs) {
    if (byName.has(entry.name)) {
      throw new CodedError('marketNameClash', `the market index lists pack "${entry.name}" more than once; the install/update target would be ambiguous; nothing was written`, { params: { pack: entry.name } })
    }
    byName.set(entry.name, entry)
  }
  return byName
}

/** Defensive read of the market's publisher identity fields (old markets omit them). */
function marketIdentityOf(row: { org?: unknown; author?: unknown }): { org?: string; author?: string } {
  return {
    ...(typeof row.org === 'string' && row.org.length > 0 ? { org: row.org } : {}),
    ...(typeof row.author === 'string' && row.author.length > 0 ? { author: row.author } : {}),
  }
}

/** One market index row (format-2 /api/index — the fields install.mjs consumes). */
interface MarketIndexEntry {
  readonly name: string
  readonly version: string
  readonly tarball: string
  readonly tarballSha256: string
  readonly contentHash: string
  readonly consumes?: readonly unknown[]
  /** Publisher display name (newer markets; read defensively at every boundary). */
  readonly author?: unknown
  /** Publisher org — the qualified identity is org/name@version (newer markets). */
  readonly org?: unknown
  readonly compatibleFrom?: unknown
}

function consumesOf(entry: MarketIndexEntry): readonly string[] {
  return Array.isArray(entry.consumes) ? entry.consumes.filter((c): c is string => typeof c === 'string') : []
}

/** The index entry's backward-compat floor, read defensively: an old market
 * never sends the field, which reads as "no floor, no check" (market
 * contract compatibility discipline). A malformed value degrades the same
 * way rather than failing the whole update. */
function compatibleFromOf(entry: MarketIndexEntry): string | undefined {
  return typeof entry.compatibleFrom === 'string' && entry.compatibleFrom.length > 0 ? entry.compatibleFrom : undefined
}

/** Installed packs that consume `name` and sit BELOW `floor` — updating
 * `name` may break exactly these consumers. The caller's `exclude` keeps
 * suite siblings out of the suite-update lane's report (only consumers
 * OUTSIDE the suite count there). */
function consumersBelowFloor(packs: ReadonlyMap<string, Pack>, name: string, floor: string, exclude?: ReadonlySet<string>): readonly { name: string; version: string }[] {
  return [...packs.values()]
    .filter(p => p.manifest.name !== name && p.manifest.consumes.includes(name) && exclude?.has(p.manifest.name) !== true)
    .filter(p => compareVersions(p.manifest.version, floor) < 0)
    .map(p => ({ name: p.manifest.name, version: p.manifest.version }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

interface MarketIndex {
  readonly packs: readonly MarketIndexEntry[]
}

/** Numeric x.y.z compare; non-numeric segments compare lexically, missing segments as zero. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const sa = pa[i] ?? '0'
    const sb = pb[i] ?? '0'
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb
      continue
    }
    if (sa !== sb) return sa < sb ? -1 : 1
  }
  return 0
}

/** Read one pack directory's manifest name (null when the dir carries no parseable manifest). */
async function manifestNameOf(dir: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { name?: unknown }
    return typeof manifest.name === 'string' && manifest.name.length > 0 ? manifest.name : null
  } catch {
    return null
  }
}

/**
 * Local record of installed suites: packsDir/suites.json. The suite itself
 * has no directory — this flat file is the only local trace, maintained by
 * the suite lanes (install/update/delete) and backfilled from the market by
 * checkSuiteStatus, so the settings page reads installed suites from disk
 * instead of recomputing them from the market on every load. A pack the user
 * deletes behind the tools leaves a stale member row; the next online status
 * check prunes it.
 */
export interface LocalSuiteMember {
  readonly name: string
  readonly version: string
}
export interface LocalSuiteEntry {
  readonly name: string
  readonly version: string
  readonly members: readonly LocalSuiteMember[]
  readonly updatedAt: string
}
/**
 * Manifest-name → version map across the configured packsDir AND the
 * workspace tier's pack roots (workspace wins: set later). Settings-page
 * status (suite members, pack list) counts workspace-tier packs as installed
 * — they are first-class per docs/designs/pack-load-dirs.md, and a pack the
 * session actually renders with must not show as "not installed".
 */
async function scanLocalVersions(packsDir: string | undefined, workspaceRoot: string | undefined, searchUpward: boolean): Promise<Map<string, string>> {
  const dirs: string[] = []
  if (packsDir !== undefined && packsDir.length > 0) dirs.push(packsDir)
  if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
    for (const root of workspacePackRoots(workspaceRoot, searchUpward)) dirs.push(root.dir)
  }
  const scanned = await scanManifestVersions(dirs)
  const versions = new Map<string, string>()
  for (const [name, entry] of scanned) versions.set(name, entry.version)
  return versions
}

const SUITE_RECORD_FILE = 'suites.json'

export async function readSuiteRecord(packsDir: string | undefined): Promise<LocalSuiteEntry[]> {
  if (packsDir === undefined || packsDir.length === 0) return []
  try {
    const body = JSON.parse(await readFile(join(packsDir, SUITE_RECORD_FILE), 'utf8')) as { suites?: unknown }
    const rows = Array.isArray(body.suites) ? body.suites : []
    return rows.filter((r): r is LocalSuiteEntry =>
      r !== null && typeof r === 'object' &&
      typeof (r as LocalSuiteEntry).name === 'string' &&
      typeof (r as LocalSuiteEntry).version === 'string' &&
      Array.isArray((r as LocalSuiteEntry).members))
  } catch {
    return [] // no record yet, or unreadable: the lanes rebuild it
  }
}

async function writeSuiteRecord(packsDir: string | undefined, suites: readonly LocalSuiteEntry[]): Promise<void> {
  if (packsDir === undefined || packsDir.length === 0) return
  // Best-effort: an unwritable packsDir must not break the lane that wanted
  // to record — the next successful write rebuilds the file.
  try {
    const payload = { format: 1, updatedAt: new Date().toISOString(), suites }
    const target = join(packsDir, SUITE_RECORD_FILE)
    const tmp = join(packsDir, `.${SUITE_RECORD_FILE}.tmp`)
    await writeFile(tmp, JSON.stringify(payload, null, 2))
    await rename(tmp, target)
  } catch { /* keep going without the record */ }
}

/** Upsert one suite's entry (install/update) and persist the record. */
async function recordSuiteInstalled(packsDir: string | undefined, entry: LocalSuiteEntry): Promise<void> {
  const suites = (await readSuiteRecord(packsDir)).filter(s => s.name !== entry.name)
  suites.push(entry)
  suites.sort((a, b) => a.name.localeCompare(b.name))
  await writeSuiteRecord(packsDir, suites)
}

/** Remove a suite's entry and persist the record. */
async function recordSuiteRemoved(packsDir: string | undefined, name: string): Promise<void> {
  const suites = (await readSuiteRecord(packsDir)).filter(s => s.name !== name)
  await writeSuiteRecord(packsDir, suites)
}

/**
 * Suite-membership guard for the single-pack lanes. A pack that any enabled
 * market suite lists as a MEMBER is suite-managed: it cannot be installed,
 * updated, or deleted on its own — the suite lane owns its lifecycle (the
 * consumed upstreams a suite pulls in are ordinary packs and stay
 * individually manageable). An old market (no /api/suites) or an unreachable
 * one answers an EMPTY map: the guard fails open, because single-pack
 * operations must keep working where suites do not exist.
 */
export async function suiteMembershipMap(marketUrl: string, fetchImpl: typeof fetch): Promise<Map<string, readonly string[]>> {
  let rows: MarketSuiteRecord[] = []
  try {
    const response = await fetchImpl(`${marketUrl}/api/suites`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return new Map()
    const body = await response.json() as { suites?: unknown }
    rows = Array.isArray(body.suites) ? body.suites as MarketSuiteRecord[] : []
  } catch {
    return new Map()
  }
  const map = new Map<string, readonly string[]>()
  for (const row of rows) {
    const suiteName = typeof row.name === 'string' ? row.name : ''
    if (suiteName.length === 0) continue
    for (const member of Array.isArray(row.members) ? row.members.filter((m): m is string => typeof m === 'string') : []) {
      map.set(member, [...map.get(member) ?? [], suiteName])
    }
  }
  return map
}

/** The guard error: names every suite claiming the pack and points at the
 * suite lane. Thrown before anything is written. */
function suiteManagedError(name: string, suites: readonly string[]): CodedError {
  const lane = `doc_market_install { "suite": "${suites[0]}" }` + (suites.length > 1 ? ' (or another of its suites)' : '')
  return new CodedError('suiteManaged', `pack "${name}" is a member of suite${suites.length > 1 ? 's' : ''} ${suites.map(s => `"${s}"`).join(', ')}: suite members install, update, and delete through the suite, not on their own — use ${lane}, or the settings page's Suites tab; nothing was written`, { params: { pack: name, suites: suites.join(', ') } })
}

/**
 * Resolve a pack name to its directory under the packsDir root by scanning
 * manifests. The managed pack set is whatever sits in packsDir right now —
 * NOT the loaded pack map (a dir the loader rejects must stay deletable, or
 * one broken pack would lock the user out of removing it).
 * @returns the directory path.
 * @throws packNotManaged when the name matches no directory under the root.
 */
export async function resolveManagedPackDir(packsDir: string, name: string): Promise<string> {
  const available: string[] = []
  for (const dirent of await readdir(packsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
    const dir = join(packsDir, dirent.name)
    const packName = await manifestNameOf(dir)
    if (packName === null) continue
    if (packName === name) return dir
    available.push(packName)
  }
  throw new CodedError('packNotManaged', `pack "${name}" is not managed here: no directory under ${packsDir} declares that manifest name${available.length > 0 ? ` (managed: ${available.sort().join(', ')})` : ''}; nothing was written`, { params: { pack: name } })
}

/**
 * Version standing of every packsDir pack against the market index (one
 * fetch). Packs the market does not list report marketVersion undefined.
 * @throws marketUnreachable when the index fetch itself fails.
 */
export async function checkPackUpdates(deps: {
  readonly packs: ReadonlyMap<string, Pack>
  readonly packsDir?: string | undefined
  readonly workspaceRoot?: string | undefined
  readonly searchWorkspacePacksUpward?: boolean | undefined
  readonly marketUrl: string
  readonly fetchImpl?: typeof fetch
}, onlyPack?: string | undefined): Promise<readonly PackUpdateStatus[]> {
  if (deps.packsDir === undefined || deps.packsDir.length === 0) return []
  const managed = [...deps.packs.values()].filter(p => p.origin.kind === 'packsDir' && (onlyPack === undefined || p.manifest.name === onlyPack))
  // Workspace-tier packs are listed too (settings visibility parity), but the
  // update/delete lanes remain packsDir-only: a workspace pack is a directory
  // the session owns, not something the market lane writes over.
  const workspacePacks: { name: string; version: string }[] = []
  if (deps.workspaceRoot !== undefined && deps.workspaceRoot.length > 0) {
    for (const root of workspacePackRoots(deps.workspaceRoot, deps.searchWorkspacePacksUpward ?? false)) {
      let entries: Dirent[]
      try {
        entries = await readdir(root.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const dirent of entries) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
        const dir = join(root.dir, dirent.name)
        try {
          const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { name?: unknown; version?: unknown }
          if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue
          if (managed.some(p => p.manifest.name === manifest.name)) continue
          if (workspacePacks.some(p => p.name === manifest.name)) continue
          workspacePacks.push({ name: manifest.name, version: manifest.version })
        } catch { /* unparseable manifest: skip */ }
      }
    }
  }
  if (managed.length === 0 && workspacePacks.length === 0) return []
  // Single-pack check: the market's per-pack detail endpoint answers exactly
  // one record — no catalog-wide index fetch for one card.
  if (onlyPack !== undefined) {
    // A just-deleted pack is no longer installed: there is no local state to
    // show, so answer empty instead of dereferencing managed[0] (which would
    // throw on undefined and surface as a bogus marketUnreachable envelope).
    const pack = managed[0]
    if (pack === undefined) return []
    try {
      const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/packs/${encodeURIComponent(onlyPack)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
      if (response.status === 404) {
        return [{ name: onlyPack, localVersion: pack.manifest.version, onMarket: false, updateAvailable: false }]
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json() as { pack?: ({ version?: unknown } & { org?: unknown; author?: unknown }) }
      const marketVersion = typeof body.pack?.version === 'string' ? body.pack.version : undefined
      return [{
        name: onlyPack,
        localVersion: pack.manifest.version,
        onMarket: marketVersion !== undefined,
        ...(marketVersion !== undefined ? { marketVersion } : {}),
        updateAvailable: marketVersion !== undefined && compareVersions(marketVersion, pack.manifest.version) > 0,
        ...marketIdentityOf(body.pack ?? {}),
      }]
    } catch (error) {
      throw new CodedError('marketUnreachable', `could not check "${onlyPack}" against the pack market at ${deps.marketUrl} (${(error as Error).message}); showing local state only`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
    }
  }
  let index: MarketIndex
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); showing local state only`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const byName = indexByName(index)
  const managedRows = managed.map(p => {
    const entry = byName.get(p.manifest.name)
    const marketVersion = entry?.version
    return {
      name: p.manifest.name,
      localVersion: p.manifest.version,
      onMarket: marketVersion !== undefined,
      ...(marketVersion === undefined ? {} : { marketVersion }),
      updateAvailable: marketVersion !== undefined && compareVersions(marketVersion, p.manifest.version) > 0,
      ...(entry === undefined ? {} : marketIdentityOf(entry)),
    }
  })
  const workspaceRows = workspacePacks.map(p => {
    const entry = byName.get(p.name)
    const marketVersion = entry?.version
    return {
      name: p.name,
      localVersion: p.version,
      onMarket: marketVersion !== undefined,
      ...(marketVersion === undefined ? {} : { marketVersion }),
      updateAvailable: marketVersion !== undefined && compareVersions(marketVersion, p.version) > 0,
      ...(entry === undefined ? {} : marketIdentityOf(entry)),
    }
  })
  return [...managedRows, ...workspaceRows]
}

/** Parity with install.mjs dirHash: the market and this client must agree on one number. */
export async function dirHash(dir: string): Promise<string> {
  const files: string[] = []
  async function walk(current: string): Promise<void> {
    for (const dirent of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, dirent.name)
      if (dirent.isDirectory()) await walk(full)
      else files.push(full)
    }
  }
  await walk(dir)
  const hash = createHash('sha256')
  for (const file of files.sort()) {
    hash.update(relative(dir, file).split(sep).join('/'))
    hash.update('\0')
    hash.update(await readFile(file))
  }
  return `sha256:${hash.digest('hex')}`
}

/** Fetch the tarball bytes and enforce the index sha256 (410 keeps install.mjs's disabled-pack wording). */
async function fetchTarball(marketUrl: string, entry: MarketIndexEntry, fetchImpl: typeof fetch): Promise<Buffer> {
  const url = entry.tarball.startsWith('http') ? entry.tarball : `${marketUrl}${entry.tarball}`
  let response: Response
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not fetch the ${entry.name} tarball from ${url} (${(error as Error).message}); nothing was written`, { params: { url }, detail: (error as Error).message })
  }
  if (!response.ok) {
    throw new CodedError('updateFailed', `pack "${entry.name}" tarball download failed (HTTP ${response.status}) from ${url}; nothing was written`, { params: { pack: entry.name, status: response.status }, detail: `HTTP ${response.status} ${url}` })
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const gotSha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  if (gotSha !== entry.tarballSha256) {
    throw new CodedError('integrityFailed', `integrity check failed for "${entry.name}": the market index says ${entry.tarballSha256}, the download hashes to ${gotSha}; nothing was written`, { params: { pack: entry.name, why: 'tarball sha256 mismatch' } })
  }
  return bytes
}

/** Extract the tarball bytes under `extractDir` and return the pack directory
 * inside (root, or the single top-level dir). Pure Node extraction (see
 * writeTarballEntries): the previous tar/mkdir subprocess lane broke on
 * plain Windows with `spawn mkdir ENOENT`, since Windows ships neither a
 * mkdir.exe (mkdir is a cmd builtin) nor a PATH-visible tar for every host
 * process. */
async function extractPackDir(tgzBytes: Buffer, extractDir: string, name: string): Promise<string> {
  try {
    await writeTarballEntries(tgzBytes, extractDir)
  } catch (error) {
    throw new CodedError('updateFailed', `pack "${name}" tarball extraction failed (${(error as Error).message}); nothing was written`, { params: { pack: name }, detail: (error as Error).message })
  }
  const hasManifest = async (dir: string): Promise<boolean> => {
    try {
      await stat(join(dir, 'manifest.json'))
      return true
    } catch {
      return false
    }
  }
  let packDir = extractDir
  if (!(await hasManifest(packDir))) {
    const dirents = await readdir(extractDir, { withFileTypes: true })
    const dirs = dirents.filter(d => d.isDirectory())
    const sole = dirs.length === 1 ? dirs[0] : undefined
    if (sole === undefined) {
      throw new CodedError('integrityFailed', `the "${name}" archive has no single pack directory; nothing was written`, { params: { pack: name, why: 'archive layout' } })
    }
    packDir = join(extractDir, sole.name)
    if (!(await hasManifest(packDir))) {
      throw new CodedError('integrityFailed', `the "${name}" archive contains no manifest.json; nothing was written`, { params: { pack: name, why: 'no manifest' } })
    }
  }
  return packDir
}

/**
 * Update one packsDir pack from the market: download, verify (tarball sha256
 * → archive manifest name → extracted content hash), stage beside the
 * destination, swap, reload the pack map in place. A verification failure
 * aborts before the swap; a reload failure after the swap keeps the new
 * files on disk and surfaces reloadFailed (the running tools keep the old
 * spec until a successful reload — the established params-writes contract).
 * @returns the installed version.
 */
export async function updatePack(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, name: string, opts: { bypassSuiteGuard?: boolean; force?: boolean } = {}): Promise<string> {
  if (deps.packsDir === undefined || deps.packsDir.length === 0) {
    throw new CodedError('packNotManaged', `pack "${name}" is not managed here: no packsDir is configured, and builtin packs ship with the plugin package; nothing was written`, { params: { pack: name } })
  }
  if (opts.bypassSuiteGuard !== true) {
    const membership = await suiteMembershipMap(deps.marketUrl, deps.fetchImpl ?? fetch)
    const suites = membership.get(name)
    if (suites !== undefined && suites.length > 0) throw suiteManagedError(name, suites)
  }
  const dest = await resolveManagedPackDir(deps.packsDir, name)
  let index: MarketIndex
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); nothing was written`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const entry = index.packs.find(e => e.name === name)
  if (entry === undefined) {
    throw new CodedError('absentFromMarket', `pack "${name}" is not listed on the market at ${deps.marketUrl}, so there is nothing to update from; nothing was written. Publish it there first, or install it into the packsDir directly`, { params: { pack: name, url: deps.marketUrl } })
  }
  // Backward-compat gate (docs/designs/pack-market-contract.md): when the NEW
  // version declares a compat floor and an installed consumer sits below it,
  // the update needs an explicit force — the first call refuses and names the
  // affected consumers (upgrade them first), the confirmed re-call proceeds.
  const floor = compatibleFromOf(entry)
  if (floor !== undefined && opts.force !== true) {
    const affected = consumersBelowFloor(deps.packs, name, floor)
    if (affected.length > 0) {
      throw new CodedError('compatBreak', `updating "${name}" to ${entry.version} may break installed consumers below its compat floor ${floor}: ${affected.map(a => `${a.name}@${a.version}`).join(', ')}. Upgrade those consumers to their latest versions first, then update; or re-call with force: true to update anyway`, { params: { pack: name, floor, consumers: affected.map(a => `${a.name}@${a.version}`).join(', ') } })
    }
  }
  const packsDir = deps.packsDir
  return swapFromMarket({ ...deps, packsDir }, name, entry, dest)
}

/** The shared download → verify → stage → swap → reload pipeline behind
 * updatePack and installPack (the params-writes hot-swap contract: the SAME
 * Map instance the tools hold, so the change is visible mid-session). */
async function swapFromMarket(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir: string
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, name: string, entry: MarketIndexEntry, dest: string): Promise<string> {
  const bytes = await fetchTarball(deps.marketUrl, entry, deps.fetchImpl ?? fetch)
  const staging = join(deps.packsDir, `.${name}.staging`)
  const tmpRoot = await mkdtemp(join(tmpdir(), `docwright-update-${name}-`))
  let installedVersion = ''
  try {
    const extractDir = join(tmpRoot, 'x')
    const packDir = await extractPackDir(bytes, extractDir, name)
    let manifest: { name?: unknown; version?: unknown }
    try {
      manifest = JSON.parse(await readFile(join(packDir, 'manifest.json'), 'utf8')) as { name?: unknown; version?: unknown }
    } catch (error) {
      throw new CodedError('integrityFailed', `the "${name}" archive manifest is not valid JSON (${(error as Error).message}); nothing was written`, { params: { pack: name, why: 'manifest not parseable' }, detail: (error as Error).message })
    }
    if (manifest.name !== name) {
      throw new CodedError('integrityFailed', `integrity mismatch for "${name}": the market index serves an archive whose manifest declares "${String(manifest.name)}"; nothing was written`, { params: { pack: name, why: 'manifest name mismatch' } })
    }
    const hash = await dirHash(packDir)
    if (hash !== entry.contentHash) {
      throw new CodedError('integrityFailed', `content hash mismatch for "${name}": the market index says ${entry.contentHash}, the archive hashes to ${hash}; nothing was written`, { params: { pack: name, why: 'content hash mismatch' } })
    }
    // Atomic-ish landing (install.mjs parity): stage inside the packsDir so
    // the final rename stays on one filesystem, then swap.
    await rm(staging, { recursive: true, force: true })
    await cp(packDir, staging, { recursive: true })
    await rm(dest, { recursive: true, force: true })
    await rename(staging, dest)
    installedVersion = typeof manifest.version === 'string' ? manifest.version : String(manifest.version)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  }
  await reloadPacksInPlace(deps)
  return installedVersion
}

/** One landed pack of an install. */
export interface InstallOutcome {
  readonly name: string
  readonly version: string
  readonly dest: string
  /** True when a pack directory declaring this manifest name already existed. */
  readonly existed: boolean
  /** True when the installed version already matched the market — nothing was downloaded. */
  readonly unchanged?: boolean
}

/**
 * The install closure of `requested`: the pack plus its transitive consumed
 * upstreams, dependencies first — the unit "installing a chain pack" actually
 * lands. A consumes target that is neither on the market nor installed
 * locally fails loud naming the requester.
 */
export function resolveInstallClosure(index: MarketIndex, requested: string, installedLocally: ReadonlySet<string>): readonly MarketIndexEntry[] {
  const byName = indexByName(index)
  const order: MarketIndexEntry[] = []
  const seen = new Set<string>()
  const visit = (name: string, requester: string | undefined): void => {
    if (seen.has(name)) return
    seen.add(name)
    const entry = byName.get(name)
    if (entry === undefined) {
      if (installedLocally.has(name)) return // satisfied locally (installed pack or builtin-merged)
      throw new CodedError('absentFromMarket', `pack "${requested}" needs "${name}" (consumes chain${requester !== undefined ? ` of "${requester}"` : ''}), but it is neither listed on the market nor installed; nothing was written`, { params: { pack: requested } })
    }
    for (const up of consumesOf(entry)) visit(up, name)
    order.push(entry)
  }
  visit(requested, undefined)
  return order
}

/**
 * The install-time cycle gate (docs/designs/pack-graph.md): simulate the pack
 * set AFTER the closure lands (installed packs; closure entries win same-name
 * clashes, since installing updates them) and refuse when the resulting
 * consumes graph contains a loop through any closure member. A pre-existing
 * loop the install does not touch is the load path's finding, not this
 * install's fault — only loops the landing itself creates block here, before
 * anything is written.
 */
function assertNoInstallCycle(installed: ReadonlyMap<string, Pack>, closure: readonly MarketIndexEntry[]): void {
  const simulated = new Map<string, Pack>()
  for (const [name, pack] of installed) {
    simulated.set(name, { manifest: { name, consumes: pack.manifest.consumes } } as never as Pack)
  }
  for (const entry of closure) {
    simulated.set(entry.name, { manifest: { name: entry.name, consumes: consumesOf(entry) } } as never as Pack)
  }
  const landing = new Set(closure.map(entry => entry.name))
  for (const cycle of detectConsumesCycles(simulated)) {
    if (cycle.some(name => landing.has(name))) {
      throw new CodedError('consumesCycle', `installing would create a consumes cycle (${formatConsumesCycle(cycle)}): a cyclic chain can never be rooted, so these packs could never generate; nothing was written. Fix: publish a corrected version of one of these packs with the loop edge removed from its manifest, then install again`, { params: { cycle: formatConsumesCycle(cycle) } })
    }
  }
}

/**
 * Install a pack from the market into the packsDir (the doc_market_install
 * lane): the CONSUMES CLOSURE is the unit — the requested pack plus its
 * transitive upstreams land behind one caller-owned confirmation gate, then
 * ONE in-place reload makes all of them visible mid-session. Members whose
 * installed version already matches the market are skipped (unchanged);
 * installing an existing name updates it in place.
 */
export async function installPack(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, name: string): Promise<{ installed: readonly InstallOutcome[] }> {
  if (deps.packsDir === undefined || deps.packsDir.length === 0) {
    throw new CodedError('packNotManaged', `pack "${name}" cannot be installed: no packsDir is configured (set config.packsDir — packs install there and join the builtin merge)`, { params: { pack: name } })
  }
  // Suite-member guard on the REQUESTED pack only: its consumed upstreams may
  // themselves belong to other suites — being pulled in as a dependency is
  // ordinary chain install, not a single-pack install of the member.
  const membership = await suiteMembershipMap(deps.marketUrl, deps.fetchImpl ?? fetch)
  const memberOf = membership.get(name)
  if (memberOf !== undefined && memberOf.length > 0) throw suiteManagedError(name, memberOf)
  let index: MarketIndex
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); nothing was written`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const closure = resolveInstallClosure(index, name, new Set(deps.packs.keys()))
  assertNoInstallCycle(deps.packs, closure)
  const packsDir = deps.packsDir
  const outcomes = await landClosure({ ...deps, packsDir }, closure, name)
  return { installed: outcomes }
}

/** Land a resolved closure (dependencies first): members already installed at
 * the market version are skipped; every other member downloads, verifies, and
 * swaps. One in-place reload makes ALL of them visible mid-session. A
 * mid-closure failure keeps the already-landed members on disk, reloads so
 * the session sees the partial install, and surfaces the failing member. */
async function landClosure(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir: string
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, closure: readonly MarketIndexEntry[], requester: string): Promise<readonly InstallOutcome[]> {
  const outcomes: InstallOutcome[] = []
  try {
    for (const entry of closure) {
      const local = deps.packs.get(entry.name)
      const existing = await findManagedPackDir(deps.packsDir, entry.name)
      if (local !== undefined && existing !== undefined && local.manifest.version === entry.version) {
        outcomes.push({ name: entry.name, version: entry.version, dest: existing, existed: true, unchanged: true })
        continue
      }
      const dest = existing ?? join(deps.packsDir, entry.name)
      const version = await swapFromMarket({ ...deps, packsDir: deps.packsDir }, entry.name, entry, dest)
      outcomes.push({ name: entry.name, version, dest, existed: existing !== undefined })
    }
  } catch (error) {
    // Members before the failure landed on disk; reload so the session sees
    // the partial install instead of a stale map, then surface the failure.
    await reloadPacksInPlace(deps).catch(() => {})
    throw error
  }
  await reloadPacksInPlace(deps)
  return outcomes
}

/** Manifest-name scan without the throw (install's existing-vs-new branch).
 * A packsDir that does not exist yet simply has no existing pack — the swap
 * stage creates it (staging copy + rename). */
async function findManagedPackDir(packsDir: string, name: string): Promise<string | undefined> {
  let entries: Dirent[]
  try {
    entries = await readdir(packsDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
    const dir = join(packsDir, dirent.name)
    if (await manifestNameOf(dir) === name) return dir
  }
  return undefined
}

/** Hot-swap the pack map in place (params-writes contract: the SAME Map instance the tools hold). */
async function reloadPacksInPlace(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
}): Promise<void> {
  let reloaded: ReadonlyMap<string, Pack>
  try {
    reloaded = await deps.loadPacks(deps.builtinRoot, { extra: deps.packsDir === undefined ? undefined : [deps.packsDir] })
  } catch (error) {
    throw new CodedError('reloadFailed', `packs updated on disk, but reloading failed: ${(error as Error).message}; the running tools keep the previous configuration until a successful reload`, { detail: (error as Error).message })
  }
  deps.packs.clear()
  for (const [name, loaded] of reloaded) deps.packs.set(name, loaded)
}

/**
 * Delete one packsDir pack: resolve by manifest name, remove the directory,
 * reload in place (which also restores a same-name builtin override if one
 * exists). Chained packs that consume the deleted name keep loading; their
 * next generation fails loud on the missing upstream.
 */
/** Retired pack copies kept per name under <packsDir>/.trash (deletePack). */
export const TRASH_KEEP = 5

/** Drop the oldest retired copies of one pack beyond {@link TRASH_KEEP}.
 * Entries are `<name>-<stamp>`; the stamp sorts, so name order is age order.
 * Best-effort: a prune failure never fails the delete that triggered it. */
async function pruneTrash(trashRoot: string, name: string): Promise<void> {
  try {
    const entries = await readdir(trashRoot)
    const mine = entries.filter(e => e.startsWith(`${name}-`)).sort()
    for (const stale of mine.slice(0, Math.max(0, mine.length - TRASH_KEEP))) {
      await rm(join(trashRoot, stale), { recursive: true, force: true })
    }
  } catch {
    // No .trash dir or unreadable: nothing to prune.
  }
}

export async function deletePack(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  /** When configured, enables the suite-member guard (marketUrl-less callers
   * — legacy lanes — delete without the guard, as before). */
  readonly marketUrl?: string | undefined
  readonly fetchImpl?: typeof fetch
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  /** Best-effort cleanup: the deleted name leaves the disabled list (docs/designs/pack-load-dirs.md 启用与禁用). */
  readonly cleanupDisabled?: (names: readonly string[]) => Promise<void>
}, name: string, opts: { force?: boolean; bypassSuiteGuard?: boolean } = {}): Promise<void> {
  if (deps.packsDir === undefined || deps.packsDir.length === 0) {
    throw new CodedError('packNotManaged', `pack "${name}" is not managed here: no packsDir is configured, and builtin packs ship with the plugin package; nothing was written`, { params: { pack: name } })
  }
  if (opts.bypassSuiteGuard !== true && deps.marketUrl !== undefined) {
    const membership = await suiteMembershipMap(deps.marketUrl, deps.fetchImpl ?? fetch)
    const suites = membership.get(name)
    if (suites !== undefined && suites.length > 0) throw suiteManagedError(name, suites)
  }
  // Deleting a pack other installed packs consume breaks their chains (their
  // next generation loses the upstream stage). Refuse unless the caller
  // explicitly forces it; the UI's second confirm click is that force.
  const consumers = [...deps.packs.values()]
    .filter(p => p.manifest.name !== name && p.manifest.consumes.includes(name))
    .map(p => p.manifest.name)
    .sort()
  if (consumers.length > 0 && opts.force !== true) {
    throw new CodedError('packInUse', `pack "${name}" is consumed by installed packs (${consumers.join(', ')}); deleting it breaks their chains. Re-call with force: true to delete anyway, or keep it`, { params: { pack: name, consumers: consumers.join(', ') } })
  }
  const dir = await resolveManagedPackDir(deps.packsDir, name)
  // Retire, don't destroy: move the directory into <packsDir>/.trash (same
  // filesystem, so a rename) and keep the newest TRASH_KEEP copies per name.
  // Local-authored packs are often unrecoverable — the market never had them
  // — and a rm -rf here made a stray click permanent (2026-11-28: the only
  // copy of a locally authored pack was lost this way). The loader skips dot
  // directories, so a retired copy never loads or shadows.
  // Second-precision stamp: two quick deletes share one backup name, and the
  // collision path below replaces the older copy with the fresher one.
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-')
  const trashRoot = join(deps.packsDir, '.trash')
  const trashTarget = join(trashRoot, `${name}-${stamp}`)
  try {
    await mkdir(trashRoot, { recursive: true })
    // Same-name backup already there (two deletes within the same second):
    // the old copy loses — the new one is strictly fresher.
    await rm(trashTarget, { recursive: true, force: true })
    await rename(dir, trashTarget)
  } catch {
    await rm(dir, { recursive: true, force: true })
  }
  await pruneTrash(trashRoot, name)
  await reloadPacksInPlace(deps)
  if (deps.cleanupDisabled !== undefined) await deps.cleanupDisabled([name]).catch(() => {})
}

/** One market suite record (GET /api/suites rows and /api/suites/{name}). */
/** Tags as a string array; a legacy single `category` string degrades to a
 * one-element array (market contract: the server may be older than the
 * plugin — read defensively at every boundary). */
function tagsOf(record: { tags?: unknown; category?: unknown }): string[] {
  if (Array.isArray(record.tags)) return record.tags.filter((t): t is string => typeof t === 'string')
  return typeof record.category === 'string' && record.category.length > 0 ? [record.category] : []
}

interface MarketSuiteRecord {
  readonly name?: unknown
  readonly version?: unknown
  readonly description?: unknown
  readonly category?: unknown
  /** Publisher org — the qualified suite identity is org/name (newer markets). */
  readonly org?: unknown
  readonly members?: unknown
}

export interface SuiteDetail {
  readonly name: string
  readonly version: string
  readonly description: unknown
  /** Domain tags; legacy single-category markets degrade to one element. */
  readonly tags: readonly string[]
  /** Publisher org; empty on old markets (display-only fallback to the bare name). */
  readonly org: string
  readonly members: readonly string[]
}

function suiteRecordOf(record: MarketSuiteRecord): SuiteDetail {
  return {
    name: typeof record.name === 'string' ? record.name : '',
    version: typeof record.version === 'string' ? record.version : '',
    description: record.description,
    tags: tagsOf(record),
    org: typeof record.org === 'string' ? record.org : '',
    members: Array.isArray(record.members) ? record.members.filter((m): m is string => typeof m === 'string') : [],
  }
}

/** GET /api/suites/{name}: null on a 404 (an old market or an unknown suite
 * — the caller words the error), CodedError marketUnreachable on fetch or
 * server failures. */
async function fetchSuiteDetail(marketUrl: string, suite: string, fetchImpl: typeof fetch): Promise<SuiteDetail | null> {
  let response: Response
  let body: unknown
  try {
    response = await fetchImpl(`${marketUrl}/api/suites/${encodeURIComponent(suite)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (response.status === 404) return null
    body = await response.json()
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${marketUrl} (${(error as Error).message}); nothing was written`, { params: { url: marketUrl }, detail: (error as Error).message })
  }
  if (!response.ok) {
    throw new CodedError('marketUnreachable', `could not read suite "${suite}" from the pack market at ${marketUrl} (HTTP ${response.status}); nothing was written`, { params: { url: marketUrl }, detail: `HTTP ${response.status}` })
  }
  // The market wraps the detail: { ok, suite: {name, version, ..., members},
  // members: expanded cards }. The suite record carries the member NAME list.
  const suiteBody = body !== null && typeof body === 'object' ? (body as { suite?: unknown }).suite : undefined
  if (suiteBody === undefined || suiteBody === null || typeof suiteBody !== 'object') {
    return null
  }
  return suiteRecordOf(suiteBody as MarketSuiteRecord)
}

/** Suite-absent error (old market or unknown suite): same family as a pack
 * absent from the market — problem + cause + fix, nothing written. */
function suiteAbsentError(suite: string, marketUrl: string): CodedError {
  return new CodedError('absentFromMarket', `suite "${suite}" is not offered by the pack market at ${marketUrl} (the market may not support suites, or the suite name is wrong); nothing was written`, { params: { pack: suite, url: marketUrl } })
}

/**
 * The merged install closure of a SUITE: every member's resolveInstallClosure
 * over ONE shared visit set, so a pack consumed by several members lands once
 * and dependencies stay first. A needed name that is neither on the market
 * nor installed locally fails loud naming the suite.
 */
export function resolveSuiteInstallClosure(index: MarketIndex, suite: SuiteDetail, installedLocally: ReadonlySet<string>): readonly MarketIndexEntry[] {
  const byName = indexByName(index)
  const order: MarketIndexEntry[] = []
  const seen = new Set<string>()
  const visit = (name: string, requester: string | undefined): void => {
    if (seen.has(name)) return
    seen.add(name)
    const entry = byName.get(name)
    if (entry === undefined) {
      if (installedLocally.has(name)) return // satisfied locally (installed pack or builtin-merged)
      throw new CodedError('absentFromMarket', `suite "${suite.name}" needs "${name}" (${requester === undefined ? 'a member' : `consumes chain of "${requester}"`}), but it is neither listed on the market nor installed; nothing was written`, { params: { pack: name } })
    }
    for (const up of consumesOf(entry)) visit(up, name)
    order.push(entry)
  }
  for (const member of suite.members) visit(member, undefined)
  return order
}

/**
 * Install a suite from the market into the packsDir (the doc_market_install
 * suite lane): the UNIT is the merged closure of all members — each member
 * plus its transitive consumed upstreams, deduplicated, dependencies first,
 * behind one caller-owned confirmation gate, then ONE in-place reload makes
 * everything visible mid-session. Members already installed at the market
 * version are skipped (unchanged), so retrying a partially failed install
 * only lands what is missing.
 */
export async function installSuite(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, suite: string): Promise<{ suite: SuiteDetail; installed: readonly InstallOutcome[] }> {
  if (deps.packsDir === undefined || deps.packsDir.length === 0) {
    throw new CodedError('packNotManaged', `suite "${suite}" cannot be installed: no packsDir is configured (set config.packsDir — packs install there and join the builtin merge)`, { params: { pack: suite } })
  }
  let index: MarketIndex
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); nothing was written`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const detail = await fetchSuiteDetail(deps.marketUrl, suite, deps.fetchImpl ?? fetch)
  if (detail === null || detail.members.length === 0) throw suiteAbsentError(suite, deps.marketUrl)
  const closure = resolveSuiteInstallClosure(index, detail, new Set(deps.packs.keys()))
  assertNoInstallCycle(deps.packs, closure)
  const installed = await landClosure({ ...deps, packsDir: deps.packsDir }, closure, suite)
  // Record the suite locally (packsDir/suites.json): members that actually
  // landed with their landed versions.
  const landedVersions = new Map(installed.map(o => [o.name, o.version]))
  await recordSuiteInstalled(deps.packsDir, {
    name: detail.name,
    version: detail.version,
    members: detail.members
      .filter(member => landedVersions.has(member))
      .map(member => ({ name: member, version: landedVersions.get(member)! })),
    updatedAt: new Date().toISOString(),
  })
  return { suite: detail, installed }
}

/**
 * Update a suite: every member that is installed locally and has a newer
 * market version goes through the existing updatePack pipeline; members
 * already current stay untouched; members missing locally (or no longer on
 * the market) are reported, not installed — installing is the suite lane's
 * job, updating only refreshes what is there.
 */
export async function updateSuite(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
}, suite: string, opts: { force?: boolean } = {}): Promise<{ suite: SuiteDetail; updated: readonly { name: string; version: string }[]; unchanged: readonly string[]; missing: readonly string[] }> {
  const detail = await fetchSuiteDetail(deps.marketUrl, suite, deps.fetchImpl ?? fetch)
  if (detail === null || detail.members.length === 0) throw suiteAbsentError(suite, deps.marketUrl)
  let index: MarketIndex
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); nothing was written`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const byName = indexByName(index)
  // Aggregated backward-compat gate (docs/designs/pack-market-contract.md):
  // ONE confirmation covers the whole suite — every member whose new version
  // declares a compat floor reports its below-floor consumers OUTSIDE the
  // suite here; the confirmed re-call proceeds for all of them at once.
  if (opts.force !== true) {
    const members = new Set(detail.members)
    const rows: string[] = []
    for (const member of detail.members) {
      const entry = byName.get(member)
      const local = deps.packs.get(member)
      if (entry === undefined || local === undefined) continue
      if (compareVersions(entry.version, local.manifest.version) <= 0) continue
      const floor = compatibleFromOf(entry)
      if (floor === undefined) continue
      const affected = consumersBelowFloor(deps.packs, member, floor, members)
      if (affected.length > 0) rows.push(`${member} → ${affected.map(a => `${a.name}@${a.version}`).join(', ')} (floor ${floor})`)
    }
    if (rows.length > 0) {
      throw new CodedError('compatBreak', `updating suite "${suite}" may break installed consumers outside the suite: ${rows.join('; ')}. Upgrade those consumers to their latest versions first, then update; or re-call with force: true to update anyway`, { params: { pack: suite, consumers: rows.join('; ') } })
    }
  }
  const updated: { name: string; version: string }[] = []
  const unchanged: string[] = []
  const missing: string[] = []
  for (const member of detail.members) {
    const entry = byName.get(member)
    const local = deps.packs.get(member)
    const existing = await findManagedPackDir(deps.packsDir ?? '', member)
    if (entry === undefined || local === undefined || existing === undefined) {
      missing.push(member)
      continue
    }
    if (compareVersions(entry.version, local.manifest.version) <= 0) {
      unchanged.push(member)
      continue
    }
    updated.push({ name: member, version: await updatePack(deps, member, { bypassSuiteGuard: true, force: true }) })
  }
  // Refresh the local record: bumped members get their new versions, and the
  // suite's own version tracks the market's current suite version. A suite
  // installed before this record existed gets its entry created here.
  const record = (await readSuiteRecord(deps.packsDir)).find(s => s.name === detail.name)
  const bumped = new Map(updated.map(u => [u.name, u.version]))
  const memberVersions = (record?.members ?? detail.members.map(m => ({ name: m, version: '' })))
    .map(m => ({ name: m.name, version: bumped.get(m.name) ?? deps.packs.get(m.name)?.manifest.version ?? m.version }))
    .filter(m => m.version !== '')
  if (memberVersions.length > 0) {
    await recordSuiteInstalled(deps.packsDir, {
      name: detail.name,
      version: detail.version,
      members: memberVersions,
      updatedAt: new Date().toISOString(),
    })
  }
  return { suite: detail, updated, unchanged, missing }
}

/**
 * Delete a suite: the installed members are the unit — EVERY installed
 * member goes together (members are never deleted one by one, whether or
 * not something outside the suite consumes them). When NO member has an
 * external consumer, one confirm deletes. When some member IS consumed
 * outside the suite, the first call refuses and names those consumers
 * (their chains break); the explicit force re-call — the UI's force
 * checkbox — deletes the whole suite anyway.
 */
export async function deleteSuite(deps: {
  readonly packs: Map<string, Pack>
  readonly builtinRoot: string
  readonly packsDir?: string | undefined
  readonly marketUrl: string
  readonly loadPacks: (builtinRoot: string, dirs: { extra?: readonly string[] | undefined }) => Promise<ReadonlyMap<string, Pack>>
  readonly fetchImpl?: typeof fetch
  readonly cleanupDisabled?: (names: readonly string[]) => Promise<void>
}, suite: string, opts: { force?: boolean } = {}): Promise<{ deleted: readonly string[] }> {
  const detail = await fetchSuiteDetail(deps.marketUrl, suite, deps.fetchImpl ?? fetch)
  if (detail === null || detail.members.length === 0) throw suiteAbsentError(suite, deps.marketUrl)
  // The member set is the inside-suite boundary: a consumer outside it is
  // the only reason the delete needs force. Sibling members consuming each
  // other is the designed shape and never triggers it.
  const members = new Set(detail.members)
  const external: string[] = []
  for (const member of detail.members) {
    for (const consumer of [...deps.packs.values()].filter(p => p.manifest.name !== member && p.manifest.consumes.includes(member)).map(p => p.manifest.name)) {
      if (!members.has(consumer) && !external.includes(consumer)) external.push(consumer)
    }
  }
  if (external.length > 0 && opts.force !== true) {
    throw new CodedError('suiteConsumed', `suite "${suite}" has members consumed by packs outside the suite (${external.sort().join(', ')}); deleting it breaks their chains. Re-call with force: true to delete the whole suite anyway, or keep it`, { params: { pack: suite, consumers: external.sort().join(', ') } })
  }
  const deleted: string[] = []
  for (const member of detail.members) {
    const installed = deps.packs.has(member) && await findManagedPackDir(deps.packsDir ?? '', member) !== undefined
    if (!installed) continue
    await deletePack(deps, member, { force: true, bypassSuiteGuard: true })
    deleted.push(member)
  }
  await recordSuiteRemoved(deps.packsDir, detail.name)
  if (deps.cleanupDisabled !== undefined) await deps.cleanupDisabled([detail.name]).catch(() => {})
  return { deleted }
}

/** Per-member standing of one suite against the local packsDir and the
 * market index (the settings page's Suites tab rows). */
export interface SuiteMemberStatus {
  readonly name: string
  readonly localVersion?: string
  readonly marketVersion?: string
  /** True when the member is neither installed locally nor on the market. */
  readonly missing: boolean
  readonly updateAvailable: boolean
}

export interface SuiteStatus {
  readonly name: string
  readonly version: string
  readonly description: unknown
  readonly tags: readonly string[]
  /** Publisher org; empty on old markets — the UI falls back to the bare name. */
  readonly org: string
  readonly members: readonly SuiteMemberStatus[]
  /** True when at least one member pack is not installed. */
  readonly incomplete: boolean
  /** True when EVERY member's only local presence is the plugin's builtin
   * tier. The suite lanes (update/delete) require a packsDir dir per member,
   * so none of them can act on such a suite — the UI swaps the fill hint for
   * a builtin-source note instead of pointing at an install this deployment
   * has deliberately declined. */
  readonly builtinOnly: boolean
  readonly updateAvailable: boolean
}

/**
 * Suite standing for the settings UI: the market's suite list projected onto
 * the local packsDir (per-member local vs market version, missing members,
 * update availability). A market that does not know suites answers an EMPTY
 * list (the UI shows one explanatory line, no error); an unreachable market
 * throws marketUnreachable (the route degrades to a coded 200 envelope).
 */
export async function checkSuiteStatus(deps: {
  readonly packs: ReadonlyMap<string, Pack>
  readonly packsDir?: string | undefined
  readonly workspaceRoot?: string | undefined
  readonly searchWorkspacePacksUpward?: boolean | undefined
  readonly marketUrl: string
  readonly fetchImpl?: typeof fetch
}): Promise<readonly SuiteStatus[]> {
  const fetchImpl = deps.fetchImpl ?? fetch
  // The local record is the offline answer: when the market is unreachable,
  // installed suites still render from packsDir/suites.json (no market
  // versions, no update availability). No record + unreachable market is the
  // only combination that stays a loud failure.
  const localRecord = await readSuiteRecord(deps.packsDir)
  let rows: MarketSuiteRecord[]
  try {
    const response = await fetchImpl(`${deps.marketUrl}/api/suites`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (response.status === 404) {
      // Old market: the suite lane has nothing to show — but a local record
      // (e.g. installed from a market that has since been swapped) still
      // deserves its rows.
      if (localRecord.length > 0) return statusesFromRecord(localRecord, new Map())
      return []
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = await response.json() as { suites?: unknown }
    rows = Array.isArray(body.suites) ? body.suites as MarketSuiteRecord[] : []
  } catch (error) {
    if (localRecord.length > 0) return statusesFromRecord(localRecord, new Map())
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); suite status is unavailable`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  let index: MarketIndex
  try {
    const response = await fetchImpl(`${deps.marketUrl}/api/index`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    index = await response.json() as MarketIndex
  } catch (error) {
    throw new CodedError('marketUnreachable', `could not reach the pack market at ${deps.marketUrl} (${(error as Error).message}); suite status is unavailable`, { params: { url: deps.marketUrl }, detail: (error as Error).message })
  }
  const marketVersions = new Map(index.packs.map(e => [e.name, e.version]))
  // Local placement is the packsDir scan (manifest-name keyed) — NOT the
  // loaded pack map, which also contains builtin packs a suite member must
  // not be credited against.
  const localVersions = await scanLocalVersions(deps.packsDir, deps.workspaceRoot, deps.searchWorkspacePacksUpward ?? false)
  const statuses = rows.map(record => {
    const suite = suiteRecordOf(record)
    const members: SuiteMemberStatus[] = suite.members.map(member => {
      const localVersion = localVersions.get(member)
      const marketVersion = marketVersions.get(member)
      return {
        name: member,
        ...(localVersion === undefined ? {} : { localVersion }),
        ...(marketVersion === undefined ? {} : { marketVersion }),
        missing: localVersion === undefined && marketVersion === undefined,
        updateAvailable: localVersion !== undefined && marketVersion !== undefined && compareVersions(marketVersion, localVersion) > 0,
      }
    })
    return {
      name: suite.name,
      version: suite.version,
      description: suite.description,
      tags: suite.tags,
      org: suite.org,
      members,
      incomplete: members.some(m => m.localVersion === undefined),
      // Builtin-only means every member's active copy is the bundled one:
      // no packsDir/workspace placement the suite lanes could act on.
      builtinOnly: suite.members.length > 0 && suite.members.every(m => deps.packs.get(m)?.origin.kind === 'builtin'),
      updateAvailable: members.some(m => m.updateAvailable),
    }
  })
  // Backfill the local record from a fully successful online check: any
  // market suite with at least one member placed locally counts as installed
  // (partial installs included — the incomplete flag reports them), and
  // members the user deleted behind the tools drop out of the record.
  const installedRows = statuses.filter(s => s.members.some(m => m.localVersion !== undefined))
  if (deps.packsDir !== undefined && deps.packsDir.length > 0) {
    await writeSuiteRecord(deps.packsDir, installedRows.map(s => ({
      name: s.name,
      version: s.version,
      members: s.members.filter(m => m.localVersion !== undefined).map(m => ({ name: m.name, version: m.localVersion! })),
      updatedAt: new Date().toISOString(),
    })))
  }
  return statuses
}

/** Render statuses purely from the local record (offline mode): every member
 * is locally present by construction, so nothing reads as missing and no
 * update availability is claimed. */
function statusesFromRecord(record: readonly LocalSuiteEntry[], marketVersions: Map<string, string>): readonly SuiteStatus[] {
  return record.map(entry => {
    const members: SuiteMemberStatus[] = entry.members.map(member => ({
      name: member.name,
      localVersion: member.version,
      ...(marketVersions.get(member.name) === undefined ? {} : { marketVersion: marketVersions.get(member.name)! }),
      missing: false,
      updateAvailable: false,
    }))
    return {
      name: entry.name,
      version: entry.version,
      description: {},
      tags: [],
      org: '',
      members,
      // Offline record rows describe managed placements (suites.json is
      // written by the lanes/backfill only) — they never claim builtin-only.
      builtinOnly: false,
      incomplete: false,
      updateAvailable: false,
    }
  })
}

/**
 * Toggle one pack's enabled state (docs/designs/pack-load-dirs.md 启用与禁用):
 * the settings-page switch writes the docwright config's disabledPacks array.
 * Guards reuse the single-pack delete lanes' semantics: a suite member routes
 * to the suite (disable the suite name — it covers every member; enabling a
 * member lifts any disabled suite name that contains it), and a pack
 * consumed by enabled packs needs force. Unlike delete, nothing is removed
 * from disk: re-enabling is instant and lossless.
 */
export async function setPackDisabled(deps: {
  readonly packs: Map<string, Pack>
  readonly packsDir?: string | undefined
  readonly marketUrl?: string | undefined
  readonly fetchImpl?: typeof fetch
  /** The config's current disabledPacks array (caller reads it from its own config source). */
  readonly currentDisabled?: readonly string[] | undefined
  /** Persists the new array through the host config editor (profile patch). */
  readonly editConfig: (disabled: readonly string[]) => Promise<void>
}, name: string, disabled: boolean, opts: { force?: boolean } = {}): Promise<{ disabled: readonly string[] }> {
  const current = [...deps.currentDisabled ?? []]
  const suitesOf = async (): Promise<readonly string[]> => {
    if (deps.marketUrl === undefined) return []
    const membership = await suiteMembershipMap(deps.marketUrl, deps.fetchImpl ?? fetch)
    return membership.get(name) ?? []
  }
  if (disabled) {
    const suites = await suitesOf()
    if (suites.length > 0 && !opts.force) {
      throw new CodedError('suiteManaged', `pack "${name}" is a member of suite${suites.length > 1 ? 's' : ''} ${suites.map(s => `"${s}"`).join(', ')}: disable the SUITE instead — its toggle covers every member; nothing was written`, { params: { pack: name, suites: suites.join(', ') } })
    }
    const consumers = [...deps.packs.values()]
      .filter(p => p.manifest.name !== name && !current.includes(p.manifest.name) && p.manifest.consumes.includes(name))
      .map(p => p.manifest.name)
      .sort()
    if (consumers.length > 0 && opts.force !== true) {
      throw new CodedError('packInUse', `pack "${name}" is consumed by enabled packs (${consumers.join(', ')}); disabling it breaks their chains. Re-call with force: true to disable anyway, or keep it enabled`, { params: { pack: name, consumers: consumers.join(', ') } })
    }
    if (!current.includes(name)) current.push(name)
  } else {
    // Enabling a member lifts any disabled suite name that contains it: a
    // suite entry keeps every member disabled, so the member's own toggle can
    // only take effect through the suite.
    const toRemove = new Set<string>([name, ...await suitesOf()])
    const next = current.filter(entry => !toRemove.has(entry))
    await deps.editConfig(next)
    return { disabled: next }
  }
  await deps.editConfig(current)
  return { disabled: current }
}
