import { readFile } from 'node:fs/promises'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import type { DeclarativeRule, FunctionRule, Pack, PackManifest, ParamSpec, ScoreFn } from './pack.ts'
import { isParamRef } from './pack.ts'
import { assertLocalizedText } from './description.ts'
import { assertGivenPath } from './rule-engine.ts'
import type { LocalizedText } from './description.ts'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

const SEVERITIES: readonly string[] = ['error', 'warning', 'info']
const RULE_KINDS: readonly string[] = ['minLength', 'maxLength', 'forbiddenKeywords', 'pattern']

/**
 * Directory-convention loader. Roots are ordered (later wins on same-name
 * packs, DX-H3 merge semantics) and carry their origin so provenance survives
 * loading. Loading validates manifests, rules, prompts, and language coverage
 * loudly: a broken pack fails at plugin apply, never mid-generation.
 */

/** One load root: its directory and the origin stamps packs from it carry. */
export interface PackRootSpec {
  readonly dir: string
  readonly origin: { readonly kind: Pack['origin']['kind']; readonly root: string; readonly depth?: number }
}

/** A same-name pack that lost to a later root: kept so the UI can show what is shadowed (docs/designs/pack-load-dirs.md, P3). */
export interface ShadowedCopy {
  readonly name: string
  readonly origin: Pack['origin']
  readonly dir: string
  readonly version: string
  readonly activeOrigin: Pack['origin']
  readonly activeDir: string
  readonly activeVersion: string
  /**
   * true when the shadowed copy's CONTENT equals the active copy's content
   * (manifest + schema + rules + functions source); false flags the
   * same-version stale-copy trap — identical version strings prove nothing
   * about content (real session: a stale workspace copy kept an old
   * crash-prone rule under the same version and shadowed the fixed
   * install). Absent when the two copies are the same directory (no
   * shadowing happened at all).
   */
  readonly contentMatchesActive?: boolean
}

interface RawPackDirs {
  /** Ordered roots; later roots win same-name clashes. */
  readonly roots?: readonly PackRootSpec[] | undefined
  /** Legacy shape (tests, older callers): extra roots stamped with packsDir origin, after the builtin root. */
  readonly extra?: readonly string[] | undefined
  /**
   * Load the builtin root (default true). A market-only deployment sets
   * false so the source checkout's packs/ (authoring fixture) does not
   * shadow packsDir installs — matching the published package, which ships
   * no builtin packs at all.
   */
  readonly includeBuiltin?: boolean | undefined
  /** 'allow' (default): later roots shadow same-name packs, records kept; 'error': cross-root same-name fails loud (docs/designs/pack-load-dirs.md, P3). */
  readonly shadowPolicy?: 'allow' | 'error' | undefined
}

/** Load result with the shadow records the params UI and doc_packs project. */
export interface LoadedPackSet {
  readonly packs: ReadonlyMap<string, Pack>
  readonly shadowed: readonly ShadowedCopy[]
}

/** Strict param-spec validation: declaration is the allowlist, so a broken declaration must fail at load. */
function assertParamSpec(raw: unknown, dir: string, name: string): ParamSpec {
  const where = `pack ${dir}: manifest.params.${name}`
  if (typeof raw !== 'object' || raw === null) throw new Error(`${where} must be an object`)
  const s = raw as Partial<ParamSpec>
  if (s.type !== 'number' && s.type !== 'string' && s.type !== 'boolean' && s.type !== 'object') throw new Error(`${where}.type must be number|string|boolean|object`)
  assertLocalizedText(s.description, `${where}.description`)
  for (const flag of ['required', 'overridable', 'confirm'] as const) {
    if (s[flag] !== undefined && typeof s[flag] !== 'boolean') throw new Error(`${where}.${flag} must be a boolean when present`)
  }
  // Load-time invariant (param provenance, proposal B): an overridable param's
  // baseline must pass the user once. The confirmation gate guarantees exactly
  // that for confirm params (chain-head first call always gates), so
  // overridable without confirm would make the adjustable baseline invisible.
  // confirmPolicy "none" never gates — on that unattended lane this invariant
  // provides no guarantee by design.
  if (s.overridable === true && s.confirm !== true) {
    throw new Error(`${where}.overridable requires confirm: true (an adjustable param's baseline must pass the confirmation gate once; fix: add confirm: true or drop overridable)`)
  }
  // Extraction invariant (param provenance, proposal A): an extractable
  // param's provenance channel is the confirmation table's quote column, so
  // it must be a confirm param. This also bans extractable fan-out addressing
  // (required non-confirm): those never gate and never reach the table.
  if (s.extractable === true && s.confirm !== true) {
    throw new Error(`${where}.extractable requires confirm: true (an extracted value self-proves via the confirmation table's quote column; fix: add confirm: true or drop extractable)`)
  }
  if (s.extractable !== undefined && typeof s.extractable !== 'boolean') {
    throw new Error(`${where}.extractable must be a boolean when present`)
  }
  // Engine-facing regex param: the topic-numbering convention is compiled per
  // doc_generate call (with the unicode flag), so a non-compilable default
  // must fail at load, not at first generation. Caller-passed values are
  // refused outright (doc_generate); receipt-inherited values re-throw with a
  // clear message at derivation time.
  if (name === 'topicNoPattern' && typeof s.default === 'string' && s.default.length > 0) {
    try {
      void new RegExp(s.default, 'u')
    } catch (error) {
      throw new Error(`${where}.default does not compile as a regex (the engine matches topic names with it, unicode flag): ${(error as Error).message}`)
    }
  }
  if (s.required === true) {
    // required + default is legal: a chain-necessary param whose default is
    // the standing value (always resolves, never confirm-gates on its own);
    // pure required (no default) still fails loud without an explicit value.
  } else if (s.default !== undefined) {
    const defaultMatches = s.type === 'number' ? typeof s.default === 'number' && Number.isFinite(s.default) : s.type === 'object' ? typeof s.default === 'object' && s.default !== null && !Array.isArray(s.default) : typeof s.default === s.type
    if (!defaultMatches) throw new Error(`${where}.default must match type "${s.type}"`)
  }
  if (s.type === 'object') {
    if (s.enum !== undefined) throw new Error(`${where}.enum is not supported for object params`)
    if (s.min !== undefined || s.max !== undefined) throw new Error(`${where}.min/max are only valid for number-typed params`)
  } else {
    if (s.enum !== undefined) {
      if (!Array.isArray(s.enum) || s.enum.length === 0 || s.enum.some(v => typeof v !== s.type)) {
        throw new Error(`${where}.enum must be a non-empty array of ${s.type} values`)
      }
      if (!s.enum.includes(s.default)) throw new Error(`${where}.default must be one of the declared enum values`)
    }
    if (s.type === 'number') {
      if (s.min !== undefined && (typeof s.min !== 'number' || !Number.isFinite(s.min))) throw new Error(`${where}.min must be a finite number`)
      if (s.max !== undefined && (typeof s.max !== 'number' || !Number.isFinite(s.max))) throw new Error(`${where}.max must be a finite number`)
      if (s.min !== undefined && s.max !== undefined && s.min > s.max) throw new Error(`${where}.min must be <= max`)
      const d = s.default as number | undefined
      if (d !== undefined && s.min !== undefined && d < s.min) throw new Error(`${where}.default must be >= min`)
      if (d !== undefined && s.max !== undefined && d > s.max) throw new Error(`${where}.default must be <= max`)
    } else if (s.min !== undefined || s.max !== undefined) {
      throw new Error(`${where}.min/max are only valid for number-typed params`)
    }
  }
  return s as ParamSpec
}

/** Manifest validation, exported for the params-UI write channel (S3): a proposed manifest must pass the exact load-time gate before it touches disk. */
export function assertManifest(raw: unknown, dir: string): PackManifest {
  if (typeof raw !== 'object' || raw === null) throw new Error(`pack ${dir}: manifest.json must be an object`)
  const m = raw as Partial<PackManifest>
  if (typeof m.name !== 'string' || m.name.length === 0) throw new Error(`pack ${dir}: manifest.name must be a non-empty string`)
  if (typeof m.version !== 'string' || m.version.length === 0) throw new Error(`pack ${dir}: manifest.version must be a non-empty string`)
  if (m.compatibleFrom !== undefined && (typeof m.compatibleFrom !== 'string' || m.compatibleFrom.length === 0)) {
    throw new Error(`pack ${dir}: manifest.compatibleFrom must be a non-empty version string when present (the lowest consumer version this manifest stays backward-compatible with)`)
  }
  try {
    assertLocalizedText(m.description, `pack ${dir}: manifest.description`)
  } catch (error) {
    throw new Error(`${(error as Error).message} (one line naming the document this pack generates; doc_packs shows the "en" entry to the model)`)
  }
  const description: LocalizedText = m.description
  if (!Array.isArray(m.languages) || m.languages.length === 0) throw new Error(`pack ${dir}: manifest.languages must be a non-empty array`)
  if (m.languages.some(l => typeof l !== 'string' || l.length === 0)) throw new Error(`pack ${dir}: manifest.languages entries must be non-empty strings`)
  if (m.consumes !== undefined && !Array.isArray(m.consumes)) throw new Error(`pack ${dir}: manifest.consumes must be an array when present`)
  if (m.fanout !== undefined) {
    const f = m.fanout as Partial<NonNullable<PackManifest['fanout']>> | null
    if (typeof f !== 'object' || f === null) throw new Error(`pack ${dir}: manifest.fanout must be an object { array, idField, titleField?, depth? }`)
    for (const k of ['array', 'idField'] as const) {
      if (typeof f[k] !== 'string' || (f[k] as string).length === 0) throw new Error(`pack ${dir}: manifest.fanout.${k} must be a non-empty string (the upstream array and its identity field the engine addresses by)`)
    }
    // array may be a dot path naming nested arrays ("chapters.processes"):
    // the fan-out leaf lives at the path's last segment, each segment being an
    // array field of the previous level's entries.
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(f.array as string)) {
      throw new Error(`pack ${dir}: manifest.fanout.array must be a field name or a dot path of array field names (e.g. "processes" or "chapters.processes"), got ${JSON.stringify(f.array)}`)
    }
    if (f.titleField !== undefined && (typeof f.titleField !== 'string' || f.titleField.length === 0)) throw new Error(`pack ${dir}: manifest.fanout.titleField must be a non-empty string when present`)
    if (f.depth !== undefined) {
      if (!Number.isInteger(f.depth) || (f.depth as number) < 1) {
        throw new Error(`pack ${dir}: manifest.fanout.depth must be a positive integer (the 1-based level of the fan-out array in the plan tree: 1 = top level, 2 = nested one level), got ${JSON.stringify(f.depth)}`)
      }
      const segments = (f.array as string).split('.').length
      if (f.depth !== segments) {
        throw new Error(`pack ${dir}: manifest.fanout.depth (${f.depth}) must equal the number of segments in fanout.array ("${f.array}" has ${segments}) — depth is the 1-based level of the fan-out array in the plan tree`)
      }
    }
  }
  if (m.scope !== undefined && m.scope !== 'workspace' && m.scope !== 'topic') {
    throw new Error(`pack ${dir}: manifest.scope must be "workspace" or "topic" (got ${JSON.stringify(m.scope)})`)
  }
  if (m.reuse !== undefined && typeof m.reuse !== 'boolean') {
    throw new Error(`pack ${dir}: manifest.reuse must be a boolean when present`)
  }
  if (m.requiresTopic !== undefined && typeof m.requiresTopic !== 'boolean') {
    throw new Error(`pack ${dir}: manifest.requiresTopic must be a boolean when present`)
  }
  if (m.materialsRoot !== undefined && (typeof m.materialsRoot !== 'string' || m.materialsRoot.length === 0 || isAbsolute(m.materialsRoot) || m.materialsRoot.split('/').includes('..'))) {
    throw new Error(`pack ${dir}: manifest.materialsRoot must be a workspace-relative directory path without ".." when present`)
  }
  if (m.title !== undefined) assertLocalizedText(m.title, `pack ${dir}: manifest.title`)
  if (m.author !== undefined && (typeof m.author !== 'string' || m.author.length === 0)) {
    throw new Error(`pack ${dir}: manifest.author must be a non-empty string when present`)
  }
  if (m.suite !== undefined && (typeof m.suite !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(m.suite))) {
    throw new Error(`pack ${dir}: manifest.suite must be a suite code (lowercase kebab-case, up to 64 chars) when present`)
  }
  if (m.assets !== undefined) {
    const assets = m.assets as Partial<NonNullable<PackManifest['assets']>> | null
    if (typeof assets !== 'object' || assets === null) throw new Error(`pack ${dir}: manifest.assets must be an object { icon?, images? }`)
    const relAsset = (value: unknown, what: string): string => {
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.includes('..')) {
        throw new Error(`pack ${dir}: manifest.assets.${what} must be a pack-relative path without leading '/' or '..'`)
      }
      return value
    }
    if (assets.icon !== undefined) relAsset(assets.icon, 'icon')
    if (assets.images !== undefined) {
      if (!Array.isArray(assets.images)) throw new Error(`pack ${dir}: manifest.assets.images must be an array of pack-relative paths`)
      for (const image of assets.images) relAsset(image, 'images[]')
    }
  }
  if (m.artifactPrefix !== undefined && (typeof m.artifactPrefix !== 'string' || !/^[A-Za-z0-9-]{1,12}$/.test(m.artifactPrefix))) {
    throw new Error(`pack ${dir}: manifest.artifactPrefix must be a 1-12 char [A-Za-z0-9-] string when present`)
  }
  if (m.maxRounds !== undefined && (!Number.isInteger(m.maxRounds) || m.maxRounds < 1)) {
    throw new Error(`pack ${dir}: manifest.maxRounds must be a positive integer`)
  }
  if (m.paramDriftPolicy !== undefined && m.paramDriftPolicy !== 'regenerate' && m.paramDriftPolicy !== 'revalidate') {
    throw new Error(`pack ${dir}: manifest.paramDriftPolicy must be "regenerate" or "revalidate"`)
  }
  let params: Readonly<Record<string, ParamSpec>> | undefined
  if (m.params !== undefined) {
    if (typeof m.params !== 'object' || m.params === null || Array.isArray(m.params)) {
      throw new Error(`pack ${dir}: manifest.params must be an object of { type, default, description, ... } declarations`)
    }
    const out: Record<string, ParamSpec> = {}
    for (const [name, spec] of Object.entries(m.params)) out[name] = assertParamSpec(spec, dir, name)
    params = out
  }
  // Scope/reuse defaults follow the scope semantics (docs/designs/cosmic-context.md):
  // workspace packs default reuse=true (the workspace-level analysis happens
  // once), topic packs default false (per-topic generation is progressive —
  // fan-out advances, params get retuned).
  const scope = m.scope ?? 'topic'
  if (scope === 'workspace' && m.requiresTopic === true) {
    throw new Error(`pack ${dir}: manifest.requiresTopic is meaningless on a workspace-scope pack (topic is ignored there); drop it or switch scope to "topic"`)
  }
  // Derivation contract, enforced where it belongs (load time): on a
  // topic-scope pack a matching topicNoPattern injects the derived topicNo
  // INTO the call's param overrides, and param resolution rejects undeclared
  // names — so declaring the pattern without topicNo would only crash at
  // first matching generation (real session: resume pack, CJK topic).
  if (scope !== 'workspace' && params?.topicNoPattern !== undefined && params.topicNo === undefined) {
    throw new Error(`pack ${dir}: manifest.params declares topicNoPattern on a topic-scope pack but not topicNo — when the pattern matches a topic the engine injects the derived topicNo into params, which param resolution rejects as unknown; fix: also declare topicNo ({ type: "string", description: "derived by the engine from the topic name via topicNoPattern; inherited along the chain" }) or drop topicNoPattern`)
  }
  return {
    name: m.name,
    version: m.version,
    ...(m.compatibleFrom === undefined ? {} : { compatibleFrom: m.compatibleFrom }),
    description,
    consumes: m.consumes ?? [],
    ...(m.fanout === undefined ? {} : { fanout: m.fanout }),
    scope,
    reuse: m.reuse ?? scope === 'workspace',
    languages: m.languages,
    ...(m.maxRounds === undefined ? {} : { maxRounds: m.maxRounds }),
    ...(m.paramDriftPolicy === undefined ? {} : { paramDriftPolicy: m.paramDriftPolicy }),
    ...(m.requiresTopic === undefined ? {} : { requiresTopic: m.requiresTopic }),
    ...(m.materialsRoot === undefined ? {} : { materialsRoot: m.materialsRoot }),
    ...(m.artifactPrefix === undefined ? {} : { artifactPrefix: m.artifactPrefix }),
    ...(m.author === undefined ? {} : { author: m.author }),
    ...(params === undefined ? {} : { params }),
  }
}

/**
 * Strict declarative-rule validation: a typo like severity "fatal" would
 * otherwise pass loading, never count as an error, and the loop would go
 * green over a failing rule. Kind-specific payloads are validated and
 * patterns compile-checked here.
 */
/** Numeric bound: literal or a reference to a declared number-typed param. */
function assertBound(value: unknown, dir: string, i: number, kind: string, side: string, params: Readonly<Record<string, ParamSpec>> | undefined): void {
  if (isParamRef(value)) {
    const spec = params?.[value.param]
    if (spec === undefined) {
      throw new Error(`pack ${dir}: rules[${i}].${kind}.${side} references undeclared param "${value.param}" (declared: ${params === undefined || Object.keys(params).length === 0 ? 'none' : Object.keys(params).join(', ')})`)
    }
    if (spec.type !== 'number') {
      throw new Error(`pack ${dir}: rules[${i}].${kind}.${side} references param "${value.param}" of type "${spec.type}"; bound references require a number-typed param`)
    }
    if (spec.default === undefined && spec.required !== true) {
      throw new Error(`pack ${dir}: rules[${i}].${kind}.${side} references param "${value.param}" which has no default; bound references require a param that is always present (give it a default or mark it required)`)
    }
    // Bound-referenced params are consumed by resolveBound as hard validation
    // edges; an overridable bound would let materials adjust the very rule
    // that judges the adjustment — permission and validation must not tangle.
    if (spec.overridable === true) {
      throw new Error(`pack ${dir}: rules[${i}].${kind}.${side} references param "${value.param}" which is overridable; bound-referenced params must not be overridable (an adjusted bound always trips its own rule; fix: drop overridable)`)
    }
    return
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`pack ${dir}: rules[${i}].${kind} requires a finite numeric ${side} or a { param: "..." } reference`)
  }
}

function assertRule(raw: unknown, dir: string, i: number, params: Readonly<Record<string, ParamSpec>> | undefined): DeclarativeRule {
  if (typeof raw !== 'object' || raw === null) throw new Error(`pack ${dir}: rules[${i}] must be an object`)
  const r = raw as Record<string, unknown>
  for (const k of ['id', 'severity', 'given', 'field', 'suggestion']) {
    if (typeof r[k] !== 'string' || (r[k] as string).length === 0) throw new Error(`pack ${dir}: rules[${i}].${k} must be a non-empty string`)
  }
  if (!SEVERITIES.includes(String(r.severity))) {
    throw new Error(`pack ${dir}: rules[${i}].severity must be one of error|warning|info (got ${JSON.stringify(r.severity)})`)
  }
  if (!RULE_KINDS.includes(String(r.kind))) {
    throw new Error(`pack ${dir}: rules[${i}].kind must be one of ${RULE_KINDS.join('|')}`)
  }
  switch (r.kind) {
    case 'minLength':
      assertBound(r.min, dir, i, 'minLength', 'min', params)
      break
    case 'maxLength':
      assertBound(r.max, dir, i, 'maxLength', 'max', params)
      break
    case 'forbiddenKeywords':
      if (!Array.isArray(r.keywords) || r.keywords.length === 0 || r.keywords.some(k => typeof k !== 'string' || k.length === 0)) {
        throw new Error(`pack ${dir}: rules[${i}].forbiddenKeywords requires a non-empty array of non-empty strings`)
      }
      break
    case 'pattern':
      if (isParamRef(r.pattern)) {
        const spec = params?.[r.pattern.param]
        if (spec === undefined) {
          throw new Error(`pack ${dir}: rules[${i}].pattern references undeclared param "${r.pattern.param}" (declared: ${params === undefined || Object.keys(params).length === 0 ? 'none' : Object.keys(params).join(', ')})`)
        }
        if (spec.type !== 'string') {
          throw new Error(`pack ${dir}: rules[${i}].pattern references param "${r.pattern.param}" of type "${spec.type}"; pattern references require a string-typed param`)
        }
        if (spec.overridable === true) {
          throw new Error(`pack ${dir}: rules[${i}].pattern references param "${r.pattern.param}" which is overridable; pattern-referenced params must not be overridable (an adjusted pattern always trips its own rule; fix: drop overridable)`)
        }
        if (spec.default === undefined && spec.required !== true) {
          throw new Error(`pack ${dir}: rules[${i}].pattern references param "${r.pattern.param}" which has no default; pattern references require a param that is always present (give it a default or mark it required)`)
        }
        // A non-empty default must compile: a broken shipped pattern fails at
        // load, and the same gate later rejects UI edits to garbage (the
        // proposed manifest re-runs assertManifest). Empty default is legal —
        // it means the check ships disabled (empty = no check).
        if (typeof spec.default === 'string' && spec.default.length > 0) {
          try {
            void new RegExp(spec.default)
          } catch (error) {
            throw new Error(`pack ${dir}: rules[${i}].pattern references param "${r.pattern.param}" whose default does not compile: ${(error as Error).message}`)
          }
        }
      } else {
        if (typeof r.pattern !== 'string' || r.pattern.length === 0) throw new Error(`pack ${dir}: rules[${i}].pattern must be a non-empty string`)
        try {
          void new RegExp(r.pattern)
        } catch (error) {
          throw new Error(`pack ${dir}: rules[${i}].pattern does not compile: ${(error as Error).message}`)
        }
      }
      if (typeof r.mustMatch !== 'boolean') throw new Error(`pack ${dir}: rules[${i}].pattern requires a boolean mustMatch`)
      break
  }
  return r as unknown as DeclarativeRule
}

/** Function-rule modules authored by pack maintainers; validated on load. */
async function loadFunctionRules(dir: string): Promise<{ rules: readonly FunctionRule[]; sourceHash: string; score: ScoreFn | undefined }> {
  const rulesPath = join(dir, 'rules', 'functions.js')
  let source: string
  try {
    source = await readFile(rulesPath, 'utf8')
  } catch {
    return { rules: [], sourceHash: '', score: undefined }
  }
  let mod: Record<string, unknown>
  try {
    // Dynamic import needs a URL, not a raw OS path: on Windows a bare `C:\...`
    // specifier is parsed as protocol `c:` (and `#` in a path would act as a
    // URL fragment on every platform). The source-hash query busts Node's ESM
    // module cache when the file changes — the workspace packsDir tier is a
    // live load tier, and a same-URL re-import would otherwise serve the
    // previous rule set forever (while the freshly hashed source claims
    // otherwise). Unchanged files keep their cache entry.
    mod = await import(`${pathToFileURL(rulesPath).href}?fns=${sha256(source)}`)
  } catch (error) {
    // A present-but-broken functions.js must never silently disable rules.
    throw new Error(`pack ${dir}: rules/functions.js failed to import (${(error as Error).message}); fix the module or remove the file`)
  }
  const exported = mod.rules
  if (exported === undefined) throw new Error(`pack ${dir}: rules/functions.js must export a \`rules\` array`)
  if (!Array.isArray(exported)) throw new Error(`pack ${dir}: rules/functions.js \`rules\` must be an array`)
  const rules = exported.map((raw, i) => {
    const r = raw as Partial<FunctionRule>
    if (typeof r.id !== 'string' || r.id.length === 0) throw new Error(`pack ${dir}: functions.rules[${i}].id must be a non-empty string`)
    if (typeof r.suggestion !== 'string' || r.suggestion.length === 0) throw new Error(`pack ${dir}: functions.rules[${i}] must carry a suggestion`)
    if (typeof r.check !== 'function') throw new Error(`pack ${dir}: functions.rules[${i}].check must be a function`)
    if (r.severity !== undefined && !SEVERITIES.includes(String(r.severity))) {
      throw new Error(`pack ${dir}: functions.rules[${i}].severity must be error|warning|info`)
    }
    return { ...r, severity: r.severity ?? 'error' } as FunctionRule
  })
  const score = mod.score
  if (score !== undefined && typeof score !== 'function') {
    throw new Error(`pack ${dir}: rules/functions.js \`score\` export must be a function (artifact, issues) => 0-100 number`)
  }
  return { rules, sourceHash: sha256(source), score: score as ScoreFn | undefined }
}

/** Loads one pack's assets; `origin` is attached by loadPacks (it owns the root context). */
async function loadOnePack(dir: string): Promise<Omit<Pack, 'origin'>> {
  const manifest = assertManifest(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), dir)
  const schema = JSON.parse(await readFile(join(dir, 'schema.json'), 'utf8')) as Record<string, unknown>

  const rules = new Map<string, readonly DeclarativeRule[]>()
  const prompts = new Map<string, string>()
  const templates = new Map<string, string>()
  for (const lang of manifest.languages) {
    const rawRules = JSON.parse(await readFile(join(dir, 'rules', `${lang}.json`), 'utf8')) as unknown[]
    if (!Array.isArray(rawRules)) throw new Error(`pack ${dir}: rules/${lang}.json must be an array`)
    rules.set(lang, rawRules.map((r, i) => {
      const rule = assertRule(r, dir, i, manifest.params)
      // Load-time grammar check (issue #2): a rule this engine build cannot
      // execute must fail at pack load with an actionable cause — the usual
      // real-world cause is a pack newer than the running plugin build —
      // instead of mid-generation as an engine-looking crash.
      if (rule.given !== '$') assertGivenPath(rule.id, rule.given)
      return rule
    }))
    const prompt = await readFile(join(dir, 'prompts', `${lang}.md`), 'utf8')
    if (!prompt.includes('{{materials}}')) {
      throw new Error(`pack ${dir}: prompts/${lang}.md is missing the {{materials}} slot; materials would be silently dropped`)
    }
    prompts.set(lang, prompt)
    templates.set(lang, await readFile(join(dir, 'templates', `${lang}.hbs`), 'utf8'))
  }
  const goldenSample = JSON.parse(await readFile(join(dir, 'samples', 'golden.json'), 'utf8'))
  const { rules: functionRules, sourceHash, score } = await loadFunctionRules(dir)
  return { manifest, schema, rules, functionRules, score, functionsSourceHash: sourceHash, prompts, templates, goldenSample, dir }
}

/**
 * List one root's pack directories. Symlinked entries are followed: the link
 * resolves via realpath (native, so Windows reports the on-disk casing) and
 * must land on a readable directory; same-target links dedupe by realpath so
 * two links to one pack load once. No recursion happens here — the loader
 * reads known files inside each pack directory — so cyclic links cannot loop
 * (docs/designs/pack-load-dirs.md, P1).
 */
async function listPackRoots(root: string): Promise<readonly { dir: string; realDir: string }[]> {
  try {
    const entries = readdirSync(root, { withFileTypes: true })
    const out: { dir: string; realDir: string }[] = []
    const seenReal = new Set<string>()
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      // Dot directories are not pack roots: the delete lane keeps retired
      // copies in <packsDir>/.trash, and a loaded trash copy would shadow or
      // resurrect a pack the user just deleted.
      if (e.name.startsWith('.')) continue
      const dir = join(root, e.name)
      let realDir: string
      try {
        realDir = realpathSync.native(dir)
        if (!statSync(realDir).isDirectory()) continue
      } catch {
        continue // dangling link or unreadable target — skip quietly, listing is best-effort
      }
      if (seenReal.has(realDir)) continue
      seenReal.add(realDir)
      out.push({ dir, realDir })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Load built-in packs then the ordered extra roots. Same-name later entries
 * win; the loser is recorded in `shadowed` (or, under shadowPolicy 'error',
 * the clash fails loud). Same-name WITHIN one root still fails outright —
 * that is a pack-authoring bug, not a layering decision. Failures inside a
 * directory fail loud (ruleset syntax belongs to load time, decision #11).
 */
export async function loadPackSet(builtinRoot: string, dirs: RawPackDirs): Promise<LoadedPackSet> {
  const withBuiltin = dirs.includeBuiltin !== false
  const legacyExtra = (dirs.extra ?? []).map(dir => ({ dir, origin: { kind: 'packsDir' as const, root: dir } }))
  const roots = [
    ...(withBuiltin ? [{ dir: builtinRoot, origin: { kind: 'builtin' as const, root: builtinRoot } }] : []),
    ...legacyExtra,
    ...(dirs.roots ?? []),
  ]
  const packs = new Map<string, Pack>()
  const shadowed: ShadowedCopy[] = []
  for (const spec of roots) {
    const seen = new Map<string, string>()
    for (const { dir, realDir } of await listPackRoots(spec.dir)) {
      const pack = await loadOnePack(realDir)
      const clash = seen.get(pack.manifest.name)
      if (clash !== undefined) {
        throw new Error(`duplicate pack name "${pack.manifest.name}" within ${spec.dir}: both ${clash} and ${dir} declare it; rename or remove one. (A later root overriding a same-name earlier pack is intended merge semantics, but packs within one root must have unique names.)`)
      }
      seen.set(pack.manifest.name, dir)
      const existing = packs.get(pack.manifest.name)
      if (existing !== undefined) {
        if (dirs.shadowPolicy === 'error') {
          throw new Error(`pack "${pack.manifest.name}" is declared twice across load roots: ${existing.origin.root} (${existing.manifest.version}) is shadowed by ${spec.origin.root} (${pack.manifest.version}); resolve the duplication or set packShadowPolicy to "allow"`)
        }
        shadowed.push({
          name: pack.manifest.name,
          origin: existing.origin,
          dir: existing.dir,
          version: existing.manifest.version,
          activeOrigin: { ...spec.origin },
          activeDir: realDir,
          activeVersion: pack.manifest.version,
        })
      }
      packs.set(pack.manifest.name, { ...pack, origin: { ...spec.origin } })
    }
  }
  return { packs, shadowed }
}

/** Back-compat wrapper: packs only, shadow records discarded. */
export async function loadPacks(builtinRoot: string, dirs: RawPackDirs): Promise<ReadonlyMap<string, Pack>> {
  return (await loadPackSet(builtinRoot, dirs)).packs
}
