import type { Context } from '@deepseek-ai/cordis'
import { join, resolve } from 'node:path'
import { statSync } from 'node:fs'
import { AUTHORING_SKILL_NAME, readAuthoringGuide, registerAuthoringSkill, type SkillsHostContext } from './authoring-skill.ts'
import { INSTALL_SKILL_NAME, readInstallGuide, registerInstallSkill } from './install-skill.ts'
import { Config, type Config as DocwrightConfig } from './config.ts'
import { mountParamsRoutes, type ConnectionLike, type WebServerLike, type WriteChannels } from './http.ts'
import { loadPackSet, type PackRootSpec, type ShadowedCopy } from './pack-loader.ts'
import type { Pack } from './pack.ts'
import { detectConsumesCycles, formatConsumesCycle } from './pack-graph.ts'
import { applyDisabled, resolvePacksDir, workspacePackRoots } from './pack-sources.ts'
import { buildParamsPayload } from './params-rpc.ts'
import { checkPackUpdates, checkSuiteStatus, deletePack, deleteSuite, installPack, installSuite, marketUrlOf, readSuiteRecord, setPackDisabled, updatePack, updateSuite } from './pack-manage.ts'
import { packEntriesFromDir, packEntriesFromMarket, suiteZipBytes } from './pack-zip.ts'
import { makeZipSync } from './pack-zip.ts'
import { setPackParamDefault, updateConfigViaEditor, type ConfigEditorLike } from './params-writes.ts'
import { defineDocArtifactsTool, defineDocChainStatusTool, defineDocExtractTool, defineDocGenerateTool, defineDocPacksTool, defineDocSetRouteTool, defineDocValidateTool, defineMarketInstallTool, defineMarketSearchTool } from './tools.ts'

/**
 * docwright — closed-loop document generation for deepseek-harness.
 * JSON is the single source of truth; every document ships with a
 * replayable validation receipt. See docs/designs/docwright-mvp.md.
 * @module @sharework-ai/dsh-docwright
 */

export const name = 'docwright'
export const inject = ['tools', 'llm']
export { Config }
export type { DocwrightConfig }
export * from './pack.ts'
export { AUTHORING_SKILL_NAME, AUTHORING_SKILL_DESCRIPTION, AUTHORING_SKILL_WHEN_TO_USE } from './authoring-skill.ts'
export { INSTALL_SKILL_NAME, INSTALL_SKILL_DESCRIPTION, INSTALL_SKILL_WHEN_TO_USE } from './install-skill.ts'
export { createScoring, defaultScore, type Scoring } from './convergence.ts'
export { resolveEffectiveParams, type ExtractionView } from './params.ts'
export { readExtractionFile, writeExtractionFile, verifyExtraction, type ExtractionFile, type ExtractionRecord } from './extract.ts'
export { buildParamsCatalog, buildConfigCatalog, paramRoles, type ParamsCatalog, type UiConfigEntry } from './params-rpc.ts'
export { DocService, generateDocument } from './doc-service.ts'
export { runRepairLoop, type LoopExhaustReason } from './loop.ts'
export { loadPacks, assertManifest } from './pack-loader.ts'
export { checkPacks, renderPackCheckReport, type PackCheckReport, type PackCheckEntry } from './pack-check.ts'

export async function apply(ctx: Context, config: DocwrightConfig): Promise<void> {
  await registerTools(ctx, config, join(import.meta.dirname, '..', 'packs'))
}

/**
 * Pack loading is apply-time (decision #9): load failures — bad manifest,
 * broken ruleset, missing Config-default language — fail loud here.
 * Split from {@link apply} so the packs root is injectable for tests.
 * `guidesRoot` defaults to the sibling of the packs root (shipped layout)
 * and is injectable for tests; its guide feeds the pack-authoring skill
 * (docs/designs/pack-authoring.md).
 */
/** Prune disabled-list entries whose names just got deleted (docs/designs/pack-load-dirs.md 启用与禁用: delete flows clean the list). */
function pruneDisabled(config: DocwrightConfig, names: readonly string[]): readonly string[] {
  const removed = new Set(names)
  return (config.disabledPacks ?? []).filter(name => !removed.has(name))
}

export async function registerTools(ctx: Context, config: DocwrightConfig, builtinRoot: string, guidesRoot: string = join(builtinRoot, '..', 'guides')): Promise<void> {
  // Mutable copy: the params-UI write channel hot-swaps THIS instance in
  // place (clear + refill) so the tools and the RPC payload see a new pack
  // manifest default without a restart; Map satisfies every ReadonlyMap dep.
  // Zero installed packs is a legal state since the cosmic packs moved to
  // the market: the plugin loads, doc_packs lists nothing, and (with
  // marketSearch on) the discovery layer points at the market.
  //
  // Load tiers (docs/designs/pack-load-dirs.md): builtin < install dir
  // (packsDir, default $DSH_HOME/docwright/packs) < extraPacksDir — later
  // roots shadow same-name packs, records kept for the UI. The workspace
  // tier loads dynamically per call (see tools.ts), never here.
  const installDir = resolvePacksDir(config.packsDir)
  const extraDir = config.extraPacksDir !== undefined && config.extraPacksDir.trim().length > 0 ? resolve(config.extraPacksDir.trim()) : undefined
  const shadowPolicy = config.packShadowPolicy ?? 'allow'
  const canonicalRoots = (): PackRootSpec[] => [
    { dir: installDir, origin: { kind: 'packsDir', root: installDir } },
    ...(extraDir !== undefined ? [{ dir: extraDir, origin: { kind: 'extraPacksDir' as const, root: extraDir } }] : []),
    // The workspace tier is part of the apply-time map too when a workspace
    // root is configured: settings lanes (param-default writes) resolve pack
    // directories from this map, and workspace packs must be writable where
    // they live. Per-call sessions still overlay the same roots dynamically.
    ...workspacePackRoots(config.workspaceRoot ?? '', config.searchWorkspacePacksUpward ?? false)
      .filter(spec => { try { return statSync(spec.dir).isDirectory() } catch { return false } })
      .map(spec => ({ dir: spec.dir, origin: { kind: 'workspace' as const, root: spec.dir } })),
  ]
  /** One wiring point: the builtin-load switch applies to the initial load, every hot-reload, and the install lane. The legacy positional args (builtinRoot, { extra: [packsDir] }) are accepted and ignored — canonical roots resolve the same tiers plus extraPacksDir, shadow policy, and the disabled filter. */
  // Same-name copies that lost a cross-root clash on the LAST successful
  // load: the params payload renders them on the winning card so "which copy
  // is live" always has an answer (docs/designs/pack-load-dirs.md P3).
  let lastShadowed: readonly ShadowedCopy[] = []
  const loadPacksConfigured = (_root?: string, _dirs?: { extra?: readonly string[] | undefined }): Promise<ReadonlyMap<string, Pack>> =>
    loadPackSet(builtinRoot, { includeBuiltin: config.loadBuiltinPacks !== false, roots: canonicalRoots(), shadowPolicy }).then(async set => {
      lastShadowed = set.shadowed
      // Disabled names expand via the local suites.json record (suite names
      // map to their member packs); disabled packs drop out of the map and an
      // enabled pack consuming a disabled one fails loud.
      const suites = await readSuiteRecord(installDir)
      const membersOf = (name: string): readonly string[] | undefined =>
        suites.find(s => s.name === name)?.members.map(m => m.name)
      const loaded = new Map(applyDisabled(set.packs, config.disabledPacks, membersOf))
      // Consumes loops do NOT fail the load (docs/designs/pack-graph.md):
      // only the looped packs are dead — bricking the whole plugin would also
      // take down the settings page that shows the loop. The warning is the
      // operator's signal; the payload carries the loops for the graph, and
      // doc_generate refuses every pack on one with the same path.
      const cycles = detectConsumesCycles(loaded)
      if (cycles.length > 0) {
        console.warn(`[docwright] consumes cycle(s) among loaded packs: ${cycles.map(formatConsumesCycle).join('; ')} — packs on a cycle can never generate (doc_generate refuses them; the settings-page pack graph draws the loop red)`)
      }
      return loaded
    })
  // Legacy-signature shim: the install lane and older callers pass
  // (builtinRoot, { extra: [packsDir] }); canonical roots resolve the same tiers.
  const packs = new Map(await loadPacksConfigured())
  if (config.defaultLanguage !== undefined && config.defaultLanguage.length > 0) {
    const missing = [...packs.values()].filter(p => !p.manifest.languages.includes(config.defaultLanguage ?? ''))
    if (missing.length > 0) {
      throw new Error(`docwright: defaultLanguage "${config.defaultLanguage}" missing from packs: ${missing.map(p => p.manifest.name).join(', ')} (available per pack: ${[...packs.values()].map(p => `${p.manifest.name}=[${p.manifest.languages.join(',')}]`).join(' ')})`)
    }
  }
  const deps = { packs, config, ctx, builtinRoot, loadPacks: loadPacksConfigured }
  ctx.tools.register(defineDocPacksTool(deps))
  ctx.tools.register(defineDocGenerateTool(deps))
  // Route self-service (src/route.ts): the deployment owns provider/model,
  // but a fresh install has none and doc_generate refuses — the tool turns
  // that dead end into a confirmed, host-validated profile-patch write.
  ctx.tools.register(defineDocSetRouteTool(deps))
  ctx.tools.register(defineDocExtractTool(deps))
  ctx.tools.register(defineDocValidateTool(deps))
  ctx.tools.register(defineDocChainStatusTool(deps))
  ctx.tools.register(defineDocArtifactsTool(deps))
  // Layer-3 capability discovery: the market-search tool exists only when
  // the deployment enables it (default on); its absence is the off signal —
  // no copy changes at runtime.
  if (config.marketSearch !== false) {
    ctx.tools.register(defineMarketSearchTool(deps))
    ctx.tools.register(defineMarketInstallTool(deps))
  }
  // Pack-authoring skill (docs/designs/pack-authoring.md): the model face
  // teaches authoring, not only consuming. The guide is read eagerly — a
  // broken package fails loud even on hosts where the skill stays dormant.
  const guide = await readAuthoringGuide(guidesRoot)
  // The install skill mirrors the authoring one for the market lane: users
  // phrase installs as "装一个技能", which would otherwise read as
  // filesystem-skill authoring.
  const installGuide = await readInstallGuide(guidesRoot)
  ctx.inject(['skills'], (skillsCtx: Context) => {
    registerAuthoringSkill(skillsCtx as unknown as SkillsHostContext, guidesRoot, guide)
    registerInstallSkill(skillsCtx as unknown as SkillsHostContext, guidesRoot, installGuide)
  })
  // Params maintenance UI (docs/designs/param-management-ui.md): mounts on
  // the host webServer when the host provides one. A headless/CLI host never
  // resolves the service, this inject stays dormant, and the tools are
  // unaffected. Payload and connection resolve lazily per request — the
  // connection service only exists after the host's async init.
  //
  // The inject child is the primary mount path, but its wake-up has been
  // observed to be lost on dsh-web 0.2.3-alpha.2: when the child fiber is
  // created while the webServer provider is still initializing (apply raced
  // ahead of the server bind), the fiber waits forever — no error logged,
  // the callback never fires, and every /api/docwright/* request falls
  // through to the connection gateway's 404. The bounded poll below is the
  // rescue path: `ctx.get` reads the root service store directly (the same
  // lazy pattern as `editorOf`/`connection` accessors) and bypasses the
  // fiber wake-up entirely. On hosts without a webServer the poll caps out
  // silently and the dormant contract holds; the retry bound is an
  // implementation constant, not a deployment knob. `routesMounted` keeps
  // the two paths from double-registering; a webServer restart remount is
  // covered by the inject path, not by the one-shot poll.
  const editorOf = (): ConfigEditorLike => {
    const editor = (ctx as unknown as { get(name: string): unknown }).get('configEditor') as ConfigEditorLike | undefined
    if (editor === undefined || typeof editor.edit !== 'function' || typeof editor.entries !== 'function') {
      throw new Error('the host config editor is not available (cause: this dsh does not expose profile patch editing; fix: configure docwright via cordis.yml)')
    }
    return editor
  }
  const packsDirConfigured = installDir
  const writes: WriteChannels = {
    updateConfig: patch => updateConfigViaEditor(editorOf(), patch),
    setPackParamDefault: (pack, param, value, expectedOrigin) => setPackParamDefault({
      packs,
      builtinRoot,
      extraPacksDir: packsDirConfigured,
      loadPacks: loadPacksConfigured,
    }, pack, param, value, expectedOrigin),
    // The pack lane exists only when a packsDir is configured — without one
    // there is nothing to manage and the routes stay unmounted.
    packLane: {
      checkUpdates: (pack?: string | undefined) => checkPackUpdates({ packs, packsDir: packsDirConfigured, workspaceRoot: config.workspaceRoot, searchWorkspacePacksUpward: config.searchWorkspacePacksUpward, marketUrl: marketUrlOf(config) }, pack),
      updatePack: async (pack, force) => ({ version: await updatePack({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured }, pack, { force: force === true }) }),
      deletePack: (pack, opts) => deletePack({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured, cleanupDisabled: names => updateConfigViaEditor(editorOf(), { disabledPacks: pruneDisabled(config, names) }) }, pack, opts),
      // The suite lane (docs/designs/pack-suites.md): status read + per-suite
      // update/delete, same packsDir, same market, same hot-reload contract.
      suiteStatus: () => checkSuiteStatus({ packs, packsDir: packsDirConfigured, workspaceRoot: config.workspaceRoot, searchWorkspacePacksUpward: config.searchWorkspacePacksUpward, marketUrl: marketUrlOf(config) }),
      updateSuite: (suite, force) => updateSuite({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured }, suite, { force: force === true }),
      deleteSuite: (suite, force) => deleteSuite({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured, cleanupDisabled: names => updateConfigViaEditor(editorOf(), { disabledPacks: pruneDisabled(config, names) }) }, suite, { force: force === true }),
      // Market installs (docs/designs/pack-suites.md): the browser market
      // page's one-click install rides the same verified download +
      // hot-reload pipeline as the doc_market_install tool.
      installPack: pack => installPack({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured }, pack),
      installSuite: suite => installSuite({ packs, builtinRoot, packsDir: packsDirConfigured, marketUrl: marketUrlOf(config), loadPacks: loadPacksConfigured }, suite),
      // Settings-page packaging: a pack zips its LOCAL directory (the
      // author's re-submission source); a suite is fetched from the market
      // (root manifest + member tarballs unpacked here via node:zlib).
      zipPack: async pack => {
        // Prefer the loaded pack's own directory; fall back to a manifest
        // scan of the packsDir (a pack that failed to load — or was
        // disabled — is still zip-able from disk for a re-submission).
        let dir = packs.get(pack)?.dir
        if (!dir && packsDirConfigured) {
          const { readdir } = await import('node:fs/promises')
          const { readFile } = await import('node:fs/promises')
          const { join } = await import('node:path')
          for (const dirent of await readdir(packsDirConfigured, { withFileTypes: true })) {
            if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
            const candidate = join(packsDirConfigured, dirent.name)
            try {
              const manifest = JSON.parse(await readFile(join(candidate, 'manifest.json'), 'utf8'))
              if (manifest.name === pack) { dir = candidate; break }
            } catch { /* not a pack directory */ }
          }
        }
        if (!dir) throw new Error(`pack "${pack}" was not found under the configured packsDir`)
        const entries = await packEntriesFromDir(dir)
        return makeZipSync(entries)
      },
      zipSuite: suite => suiteZipBytes(marketUrlOf(config), suite, fetch),
      // The enable/disable toggle (docs/designs/pack-load-dirs.md 启用与禁用):
      // reads the live disabledPacks array, guards suite members and
      // in-use packs like the delete lanes, persists via the host editor.
      setPackDisabled: (pack, disabled, opts) => setPackDisabled(
        {
          packs,
          packsDir: packsDirConfigured,
          marketUrl: marketUrlOf(config),
          currentDisabled: config.disabledPacks,
          editConfig: next => updateConfigViaEditor(editorOf(), { disabledPacks: next }),
        },
        pack,
        disabled,
        opts,
      ),
    },
  }
  const mountDeps = {
    payload: () => buildParamsPayload(packs, Config, config, lastShadowed),
    connection: () => (ctx as unknown as { get(name: string): unknown }).get('connection') as ConnectionLike | undefined,
    writes,
  }
  let mountedBy: 'inject' | 'poll' | undefined
  let injectFired = false
  ctx.inject(['webServer'], (hostCtx: Context) => {
    injectFired = true
    if (mountedBy === 'poll') {
      // The fallback owns the live mount; a late wake must not
      // double-register against the host's duplicate-route check.
      return
    }
    const host = hostCtx as unknown as {
      effect(fn: () => () => void, name?: string): void
      webServer: WebServerLike
    }
    host.effect(() => mountParamsRoutes(host.webServer, mountDeps), 'docwright: params routes')
    // Re-fires after a webServer service restart remount here: the child
    // fiber tore down its previous routes while unloading, so a fresh
    // registration is wanted every time the inject path runs.
    mountedBy = 'inject'
  })
  // The poll rides `ctx.effect` for its disposer; minimal tool-only fakes
  // (tests, host smokes) may not carry one — skip the fallback there and
  // keep the apply contract identical to the pre-fallback plugin.
  if (typeof (ctx as { effect?: unknown }).effect === 'function') {
    ctx.effect(() => {
      const pollMs = 2_000
      const maxTries = 60
      const graceMs = 10_000
      let tries = 0
      let visibleAt: number | undefined
      const timer = setInterval(() => {
        tries += 1
        const webServer = (ctx as unknown as { get(name: string): unknown }).get('webServer') as WebServerLike | undefined
        if (webServer === undefined) {
          // Headless / no web host: stay dormant, cap the poll, keep the tools unaffected.
          if (tries >= maxTries) clearInterval(timer)
          return
        }
        visibleAt ??= Date.now()
        if (injectFired) {
          // The primary path owns the mount (or will, momentarily).
          clearInterval(timer)
          return
        }
        if (Date.now() - visibleAt >= graceMs && mountedBy === undefined) {
          mountedBy = 'poll'
          console.warn('[docwright] webServer inject child never fired (lost wake-up); params routes mounted via service-store poll')
          ctx.effect(() => mountParamsRoutes(webServer, mountDeps), 'docwright: params routes')
          clearInterval(timer)
          return
        }
        if (tries >= maxTries) clearInterval(timer)
      }, pollMs)
      return () => clearInterval(timer)
    }, 'docwright: webServer wake fallback')
  }
}
