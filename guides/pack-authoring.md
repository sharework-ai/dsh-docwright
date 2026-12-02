# Authoring docwright packs

You are authoring a **docwright pack**: the complete quality contract for one
class of documents, executed by the docwright plugin for deepseek-harness.
A pack = five aligned contracts plus proof that green is reachable:

| asset | declares | enforced |
|---|---|---|
| `manifest.json` | identity, params, scope, chaining | load time (fail loud) |
| `schema.json` | what the document looks like (structure) | every validation (ajv) |
| `rules/<lang>.json` | what "qualified" means (simple families) | every validation |
| `rules/functions.js` | cross-field / cross-artifact rules (optional) | every validation |
| `prompts/<lang>.md` | how to generate | every generation round |
| `templates/<lang>.hbs` | how to render Markdown | every generation |
| `samples/golden.json` | proof that a compliant document exists | `pack:check`, tests |
| `samples/golden.params.json` | param values for golden validation (optional) | `pack:check` only |

Optional manifest metadata for the pack market (dm.shrwk.com): `author`
(display name), `tags` (ARRAY — multi-select; whitelist: `general`, `business`, `it`,
`finance`, `education`, `entertainment`, `media`, `healthcare`, `legal`,
`engineering`, `other`), `license` (SPDX: `MIT`, `Apache-2.0`, `BSD-3-Clause`,
`BSD-2-Clause`, `ISC`), `homepage` (URL), `title` (multilingual display title —
`name` is the CODE, `title` the human name; the market falls back to `name`),
`suite` (the suite code this pack belongs to; the market materializes
membership when a suite is published — never hand-edit it), and `assets`
(`{ icon?, images? }` — pack-relative paths under `assets/`, shipped inside
the tarball and rendered by the market pages). The loader ignores unknown keys, so
these never break loading; the market's submission page reads them from the
archive and LOCKS them, so include them in `manifest.json` — filling them by
hand on the submit page is the fallback, not the norm. The market `org` shown
on cards (`org/name@version`) comes from the submitter's account, not the
manifest.

The engine gives you for free: the closed repair loop (generate → validate →
fix, with convergence detection and budgets), replayable receipts, the
confirmation gate for params, chain verification of upstream green artifacts,
fan-out addressing, artifact reuse, and Markdown rendering. **The engine never
learns your domain** — everything domain-specific lives in the pack.

Routing note: users often ask for this deliverable as a "skill" ("make me a
document-generation skill"). In docwright that deliverable **is** a pack —
the pack is the skill, upgraded with validation guardrails a bare prompt or
a filesystem SKILL.md can never provide. Do not create a filesystem skill, a
template file, or a one-off prompt instead; author the pack.

Live examples ship beside this guide: the built-in `cosmic-*` packs (a
five-stage COSMIC estimation chain plus a context-sync pack). Read one while
you work; they demonstrate every rule below.

Rule of thumb for every asset you write: **schema says what the document looks
like, rules say what counts as qualified, the prompt mirrors the rules.**
Prompt constraints the rules do not check = decorative guardrails. Rules the
prompt never mentions = blind repair loops.

## Where packs live (write path)

Two lanes; pick explicitly before writing files:

- **Repository lane** (built-in / scenario packs): work in a checkout of the
  docwright repository, packs under `packs/<name>/`. This is the only lane
  where the full test suite (mutation tests, deterministic loop tests, host
  smoke) can run. Merge via feature branch.
- **packsDir lane** (custom packs): the `packsDir` config entry is the only
  install point that does not touch the repository — market install/update/
  delete write here, and it defaults to the USER-LEVEL
  `$DSH_HOME/docwright/packs` when unset, so a deployment without a
  workspace-relative override collects packs in the home directory by
  design. A same-name pack there overrides the built-in one. If the
  directory is inside the session workspace you can write it with normal
  file tools; if outside, ask the user to place files or approve the write.
  RECOMMENDED authoring spot: the SESSION WORKSPACE's own
  `<workspace>/.docwright/packs/` tier — a separate, fixed load tier loaded
  dynamically per call (edit a pack file and the next generation call uses
  it, no plugin reload needed). It is distinct from the install dir:
  resolution order is builtin `packs/` → `packsDir` → `extraPacksDir`
  (profile-owned authoring checkout) → workspace tier, later same-name wins;
  `searchWorkspacePacksUpward` extends the workspace tier to parent
  directories, `disabledPacks` drops names (a disabled upstream fails loud).
  Keep the long-term source of truth in an authoring repository (or the
  repo lane's `packs/`) and symlink it into the workspace directory for
  debugging; publish via the market.

**Loading happens at plugin apply time**: after writing or changing pack
files OUTSIDE the workspace tier, the plugin must re-apply before
`doc_generate` sees them. Verify first
with `pack:check`, then make the plugin re-apply in ONE of three ways:
(a) session-scoped toggle — disable then enable the `include:docwright`
plugin entry via the plugin manager (live profile applies immediately; the
`doc_*` tools blink off during the toggle, and in-flight generations in other
sessions of the same profile are interrupted); (b) the market lane — publish
and install, which hot-reloads the pack map by design; (c) host restart as
the fallback. A pack whose files fail the load-time gate can take the plugin
down on re-apply — never skip the `pack:check` step before reloading.

### Modifying an existing pack: edit the copy that LOADS

Tiers shadow by name (builtin → packsDir → extraPacksDir → workspace, later
same-name wins), so the SAME pack can exist in several directories with
different content. Before editing an existing pack, locate the copy that is
actually live — `doc_packs` reports each pack's `origin` (tier), and a call
with `includeDir: true` adds `dir`, the directory the active copy loads
from (the parameter exists because selection calls skip the paths to keep
the listing lean); edit THAT directory.

- `origin: workspace` → `<workspaceRoot>/.docwright/packs/<name>/` — the
  live-edit tier: the next generation call picks the change up, no reload.
- `origin: packsDir` / `extraPacksDir` → the configured install directory —
  deployment-side customization; edit in place, then re-apply.
- `origin: builtin` → the plugin repository checkout's `packs/<name>/` —
  that is the repository lane: feature branch, full test suite, version
  bump, merge. Do NOT work around it by dropping a same-name copy into a
  higher tier: the copy shadows the source going forward, and the moment it
  lags the source (same version, older content) you have built the
  stale-copy trap — a real session crashed on a rule that only existed in a
  stale workspace copy shadowing the fixed install under the SAME version.

Version discipline is what keeps multi-copy deployments debuggable: bump the
version (third segment) on EVERY content change, in EVERY copy you touch.
The staleness gates (`packVersionStale`, `rulesetStale`, `doc_packs`
`contentMatchesActive`) compare versions and ruleset fingerprints — same
version + different content is the one state they cannot explain, so make
sure it never exists. If you temporarily shadow a live pack for local
tuning, say so in the reply and remove the copy when done; `doc_packs`
lists shadowed rows with `contentMatchesActive` so a lagging copy is always
visible — treat a `false` there as "fix the copy" and never generate
against it.

## Verify as you go

Run the checker after every asset you complete — never batch to the end:

```sh
pnpm run pack:check -- <packs-root>                # from a docwright repository checkout
pnpm run pack:check -- <packs-root> --with packs   # your pack consumes packs that live in another root (e.g. the built-in packs/)
pnpm run pack:check -- <packs-root> --with <other-workspace>/.docwright/packs
# --with takes a PACKS root (subdirectories are packs), never a workspace dir; use it
# whenever a consumed pack loads from a different deployment root than your pack.
```

`<packs-root>` is the directory whose SUBDIRECTORIES are packs (e.g. `<workspace>/.docwright/packs/`) — pointing it at one individual pack directory fails confusingly. If the session environment has no pnpm/corepack on PATH, invoke the runner directly (same thing the npm script does):

```sh
node --import tsx/esm /path/to/docwright/scripts/pack-check.ts <packs-root>
```

It runs the real loader gate (manifest, param invariants, regex compilability,
prompt slot presence, language coverage, consumes-cycle check across the
checked roots — a `consumes` loop is a red failure, because a looped chain can
never be rooted) and then validates every pack's
golden sample per language through the real schema + rules, printing a health
sheet (rule inventory, severity distribution, param table). Exit 0 = green.
Any red means fix now: the message carries the rule id and the fix hint.

Golden validation with required-no-default params: if your rules read a
required param that has no default (e.g. a budget only the user can state),
function rules skip when it is absent, but declarative references fail loud.
Ship `samples/golden.params.json` (a JSON object of `{ paramName: value }`) to
supply values for the golden run only.

## The nine stages

Stages 0-2 and 4-5 are design; 3, 6, 7 produce executable assets; 8-9 are
acceptance. Iterate freely between design and development — never skip
acceptance.

### Design sign-off gates (default: interactive)

A pack is a quality contract the user will live with — the design gets the
user's signature before any file is written. Two checkpoints:

- **Gate 1 — artifact plan (end of Stage 1)**: present the docType list,
  each artifact's granularity (single vs fan-out), reuse classification,
  and the chain sketch. Cheap to fix now, expensive after schemas exist.
  Batch workspace-hygiene asks into THIS gate: if the workspace is a git
  checkout, include the `.gitignore` question for `.docwright/tmp/` here
  (one line: tmp is not ignored — add a `.docwright/tmp/` entry? add only
  on approval; never ignore `.docwright/packs/` — authored packs are
  deliverables). Hygiene approvals ride with design approvals — never
  surface them as a separate prompt after the user has already confirmed
  the contract.
- **Gate 2 — design contract table (end of Stage 6, before Stage 3/7
  development writes any file)**: one table covering the schema shape
  (fields, enums, patterns), the **naming triple** (`artifactPrefix` +
  the `topicNoPattern` convention + the `topicNo` declaration — all three
  or none), the param table (with confirm/required/extractable flags),
  `consumes` edges, languages, and `scope`/`requiresTopic`. The SAME gate
  settles the **output format triple** — the document is what the user
  actually reads, so ask explicitly, never assume:
  1. **Data source** — which stage's artifact JSON renders into the
     document (for a doc pack: the consumed upstream type(s) and the
     fields the template reads; state them as field paths).
  2. **Genre and medium** — what kind of document this is (spec, report,
     walkthrough record, …) and the final medium: the pack renders
     markdown; if the user wants docx/pptx/html, say how that happens
     downstream (conversion step outside the pack) so it is a plan, not
     a surprise.
  3. **Sample template** — ASK the user for one: an example document or
     template from their past work ("有没有一份你想要的样例/模板？").
     A provided sample becomes the section structure source of truth for
     the Handlebars template (Stage 7 maps it onto the schema fields);
     without one, propose a section sketch in this gate and get it
     approved.
  When the medium answer (item 2) implies tooling — a converter binary, an
  asset dir, an API key — name those runtime requirements in the same gate
  and carry them into the Stage 6 `env.json` declaration.
  Wait for the user's approval, then write the assets.
- **Gate 3 — output preview (end of Stage 7, before Stage 8 acceptance)**:
  render the golden sample through the REAL template and show the user
  the markdown — "every generated document will look like this". Edit the
  template and re-preview until approved. A green rule check says nothing
  about whether the document READS well; this gate is the only place the
  user sees the shape before generation starts.

If the user asks for speed ("直接做", "一次到位", "别问我"), batch Gates 1
and 2 into ONE combined table shown before writing files, and summarize the
accepted contract in the final report — but never write pack files with no
presented contract at all. Gate 3 cannot be batched away: the preview shows
RENDERED output and only exists once the template does — for speed runs,
present it as the single remaining sign-off before acceptance.

### Stage 0 — Know the domain

Answer in writing: what documents does this scenario produce, what is the
business flow, who does what at each step? Produce a one-paragraph domain
model (each stage of the flow = one sentence defining its core object) and a
problem statement (what is unguarded today).

Hard contract: domain concepts live ONLY in packs, never in the plugin.

### Stage 1 — Plan the artifacts

List the documents. For each answer: docType name, granularity, reference
relations to other artifacts.

- Granularity: if the count grows linearly with a work object (one output per
  entry of an upstream array — per function, per clause, per requirement), it
  is fan-out granularity. If globally unique (project context, overall plan),
  it is a single artifact.
- Reusability: an artifact reused across work items (project architecture,
  glossary) becomes its own pack, workspace-scoped, `reuse: true` — **a
  reusable output is a pack, not a material** (artifacts are validated,
  anchored, and seal-correctable; materials are not). Knowledge consumed once
  is a material.

### Stage 2 — Design schemas and object relations

One `schema.json` (draft-07 or 2020-12) per artifact: fields, types, enums,
nesting, and the reference keys that anchor artifacts to each other (cosmic
anchors on `funcId`).

- Layering: **schema = structural legality (static); rules = policy
  (param-driven)**. The schema expresses the structural ceiling (context's
  three-level tree is inlined); the actual depth is a param checked by a
  function rule. Closed value sets are schema enums; unconditional
  requirements are schema `required`.
- Nesting boundary: declarative rule paths support only `$` and
  `$.field[*]` (one level). Two-plus nesting (tech's subProcesses) goes to
  function rules — foresee this while designing the schema.
- Omit prototype-era metadata fields (timestamps, human-review flags) unless
  they have generation or validation semantics.

### Stage 3 — Design and develop the rules

Translate domain quality standards into a rule set. Prefer, in order:
schema-expressible (do not write a rule) → declarative families
(`minLength` / `maxLength` / `forbiddenKeywords` / `pattern`) → function rules
(`rules/functions.js`) for cross-field, cross-artifact, nested-scope, or
param-driven checks.

- Severity: `error` = must block (structural breakage, anchor mismatch,
  budget violation, uniqueness conflicts); `warning` = quality flaw (verbose
  descriptions, caution words); `info` = style advice. Be frugal: one
  parameterized rule can subsume a family of ad-hoc rules.
- **Severity is rule-level, not issue-level**: the engine stamps every issue
  a function rule returns with the rule's declared severity — a per-issue
  severity field is ignored. A "configurable strictness" policy (e.g. a
  `coveragePolicy` param where strict = error, tolerant = warning) is
  therefore TWO rules: one per severity, each reading the param and skipping
  (returning `[]`) when the policy selects the other one.
- **Every rule carries a `suggestion` written as a fix instruction**, not a
  problem description — it feeds the repair loop's prompt.
- Every rule must be mutation-testable: if you cannot construct a broken
  sample the rule must catch, the rule is decorative — drop or redesign it.
- Parameterize bounds and regex sources with `{ "param": "<name>" }` when the
  threshold is a deployment preference rather than a domain constant.
  Declared regex params: empty string = check off; non-empty must compile
  (checked at load time).
- Cross-artifact rules: function rules receive `context.upstream` (parsed
  upstream artifacts). Its shape: an ARRAY of the parsed artifacts in the
  order the caller passed them — not keyed by pack name — so identify your
  upstream by `docType` or an identity field, and fail loud when nothing
  matches. If a consumed upstream is missing or of the wrong
  type, fail loud — never skip silently.

**Function-rule programming contract**: `rules/functions.js` is a plain
Node-loadable ESM JavaScript module — no build step, no TypeScript, no npm
dependencies, **no `import` statements** (inline your helpers). Export a
`rules` array; each entry `{ id, severity (default "error"), suggestion,
check(artifact, context?) }`; `check` returns `RuleIssue[]`
(`{ jsonPath, message, snapshot? }`; empty array = pass). Rules MUST be pure
and deterministic (output depends only on artifact and context — no I/O, no
clock, no randomness): the engine snapshots the file's sha256 into receipts,
so re-validation must reproduce the verdict. Convention: rule ids are namespaced
`<short-name>/<slug>` (e.g. `plan/cfp-total-band`).

**Scoring — the unified model, for free**: convergence scoring defaults to a
built-in severity deduction — `100 − 10×error − 3×warning − 1×info`, clamped
to 0-100. **Do not export a custom score** unless a domain weight genuinely
differs (a warning that is near-fatal in your domain); then export
`score(artifact, issues) => 0-100` from `functions.js`. A score only informs
early termination — green is ALWAYS zero errors — and a crashing or
out-of-range score fails loud.

### Stage 4 — Classify inputs, outputs, reusables

- Materials: rendered into the prompt's `{{materials}}` slot. Separate by
  semantics via `materialsRoot`: `references` = project reference knowledge
  shared across work items; `input` = the user's per-work-item input document.
  Never mix the two.
- **Persist inputs to disk before generating — never inline them.** The reuse
  pre-check compares the materials manifest (refs + content hashes). An
  `#!inline` text hashes per call, so any wording drift re-reads the model and
  regenerates an artifact whose content did not actually change. Write the
  user's per-work-item input into `<topic>/input/<name>.md` (or
  `references/` for shared knowledge) and reference it **by path** in the
  doc_generate materials; state this convention in the pack's prompt ("inputs
  live in input/, referenced by path — edit the file only when the facts
  change"). With a stable file and a deterministic pack, the second identical
  call returns `reused: true` at zero model rounds; `force: true` is the
  explicit escape hatch and should only be used when the content genuinely
  changed. Combined with the reuse declaration below this turns a re-run of a
  walkthrough (plan → records → document) from several model rounds into
  instant artifact reuse.
- Upstream: hard dependency → `consumes` (tool-verified green receipts);
  optional background → rider (the caller passes it in `upstream`; your rules
  must tolerate absence) or explicit assumption registration. A chain runs
  inside ONE topic directory: the caller passes the same `topic` to every
  pack of the chain, and upstream paths point into that topic's
  `<topic>/output/` — continuing an existing work item reuses its topic
  (find it with `doc_artifacts`; ask the user for a topic name only when no
  topic exists yet). This is a CALL-side convention, not a pack param: a
  downstream pack never declares a "topic name" parameter — the engine
  resolves the output root from the `topic` argument and pins the naming
  triple (`artifactPrefix` + `topicNoPattern`/`topicNo`) instead.
- Artifacts: `scope: "topic"` (default; lands under `<topic>/output/`) vs
  `"workspace"` (project-level directory, ignores topic). `requiresTopic:
  true` pins one-work-item-per-topic. `artifactPrefix` hands naming to the
  engine (`<PREFIX>-<topicNo>` for whole-scope, `<PREFIX>-<topicNo>-<NN>` for
  fan-out items) — **but only when `topicNo` resolves**: the derivation
  contract is a PAIR of params. The chain head declares `topicNoPattern`
  (required + default, the numbering convention comes from project reference
  materials) and `topicNo` (type + description — derived by the engine);
  downstream packs re-declare both to inherit (no defaults: a default on a
- Output subdirectory responsibilities (convention, engine-guaranteed): a
  topic's `output/` has three distinct layers. The **root** holds the
  validated artifacts (JSON), their rendered Markdown, and green receipts —
  everything the engine writes and hash-anchors. **`output/generate/`** holds
  files further derived from a green artifact by scripts (pack-bundled
  exporters, CLI post-processing): rendered SVG/PPTX/video, reports — machine
  outputs that are reproducible from the artifact and never feed back into
  validation. **`output/assets/`** holds large binary inputs captured during
  processing (screenshots, audio, fonts) — referenced by file name from the
  artifact, hash-unchanged by the engine. Packs that post-process declare
  this layout in their prompt/prompt conventions (`assets` = referenced
  binaries, `generate` = derived outputs) so every tool reads and writes the
  same predictable paths; the engine itself never enumerates or cleans these
  subdirectories.
  re-declaration would be dead data, and a required-no-default one would
  demand the value from every caller, including golden runs). A prefix
  without the pair silently degrades to timestamp names — declare all or
  none; `pack:check` fails the mismatch, and the loader rejects a
  `topicNoPattern` without its `topicNo` on a topic-scope pack (a matching
  topic injects the derived topicNo into params, which rejects undeclared
  names). Never pass
  `topicNoPattern` through doc_generate params — it is refused: the pattern
  is the pack's standing convention, and a caller-supplied one that fails to
  match the topic silently degrades naming.
- Reuse: defaults follow scope (workspace true / topic false). Declaring
  `reuse: true` on a topic pack requires every input class to be anchor-
  verifiable (materials manifest, upstream hashes, param drift policy).
  Action packs (merges, syncs) declare `reuse: false`. **Deterministic
  synthesis packs (merges, summaries, document assembly whose artifact is a
  pure function of their inputs) should explicitly declare `reuse: true`**
  even when topic-scoped: the topic default assumes progressive fan-out work,
  and without the declaration every identical re-call pays full model rounds
  (observed cost: a walkthrough chain re-ran its document stage on every
  turn). Pair the declaration with on-disk inputs (above) and verify the
  reuse path in e2e (below).

### Stage 5 — Decompose into packs and design the chain

Pack boundary = artifact boundary, not business-stage boundary. Each pack
closes its own loop (generate → validate → repair).

- Chain: `consumes` declares the DAG. Merge/back-flow actions are their own
  pack consuming two upstreams. Two fan-out addressing modes exist — pick
  one per scenario:
  - **Engine fan-out (mode A)**: the upstream planning array is named
    `functions` with a `funcId` per entry (the engine's `planCandidates`
    is hard-wired to that shape). You get `targetIndex` addressing,
    `<PREFIX>-<topicNo>-<NN>` engine naming, and a `doc_chain_status`
    coverage matrix. Right when your domain vocabulary matches (or tolerates)
    the `functions`/`funcId` shape.
  - **Declared fan-out (mode B, IMPLEMENTED 2026-11-14)**: the planning
    array uses your domain vocabulary (e.g. `epics[]` + `code`). The
    downstream pack declares it in the manifest — `fanout: { array: "epics",
    idField: "code", titleField?: "...", depth? }` — and the engine generalizes:
    targetIndex candidates list your entries, per-function artifacts are
    engine-named `<pack>-<code>`, and doc_chain_status coverage runs over
    your array (`depth` ≥ 2 when the planning array itself nests; see the
    fan-out pattern section below). Reference implementation: examples/packsdir/idea-board +
    idea-note (tests/pack-fanout-general.spec.ts). Without a declaration the
    COSMIC shape functions[]/funcId applies.
  Whichever mode: anchor by index or identity, never by prose similarity.
- **Generic consumers (rider packs)**: a pack that processes whatever artifact
  it is handed (render with a different template, reformat, review) — not a
  dedicated stage of one chain — declares `consumes: []` and takes the
  caller's `upstream` paths as riders. The engine still verifies every rider
  (green receipt, content hash, installed pack, matching version) but does
  not require any particular one; your rules must tolerate upstream absence,
  and your prompt states what the pack does with each rider. A pack dedicated
  to one upstream keeps `consumes` — the engine then enforces presence and
  type, failing loud on missing or wrong upstreams. Callers locate rider
  candidates with `doc_artifacts` (a directory's artifact listing with
  receipt standing) instead of browsing directories.
- Check what exists first: `doc_packs` may already cover the document type;
  org-specific tuning of an existing type = same-name packsDir override, not
  a fork. Chain-level shared params (numbering conventions, tree depth) are
  declared once at the chain head and inherited via receipts.

#### Suites — design them as part of the decomposition, not as an afterthought

Authoring several interrelated packs very likely means the task includes a
SUITE (a market-side named set: one install lands every member, and members
become suite-managed on every deployment). Treat the suite decision as a
first-class output of Stage 5, next to the chain sketch — the COSMIC
five-pack scenario was planned as a suite from the start, not retrofitted.

Judge by three questions: do the packs serve ONE complete scenario? Will
the user most likely want all of them installed at once? Does installing
only one or two of them still make sense on its own? All three leaning yes
→ recommend defining a suite with these packs as members; a consumes chain
by itself is NOT a suite justification (dependencies install along anyway).

Present the conclusion to the user explicitly in this stage's output —
recommended or not, with a one-sentence reason — and only put it on the
publish checklist after the user agrees. Warn the user about the lifecycle
cost before they agree: once the suite is live, members can no longer be
installed, updated, or deleted one by one anywhere — fixes ship by
publishing the pack AND bumping the suite through review. Pack the suite
around packs users will always want together; leave genuinely optional or
standalone variants out of it.

### Stage 6 — Design the params

Walk each candidate param through: type (scalar / object budget shape) →
`required` without default (ONLY for quantities that come exclusively from
user intent) vs a default (the standing value) → `confirm` (must pass the
confirmation gate) → `overridable` (materials may adjust; requires
`confirm`) → `extractable` (materials may self-prove via verbatim quote;
requires `confirm`; never on fan-out addressing params) → `enum`/`min`/`max`.

- **Mind the gap**: only the generation target (the object's `value`) enters
  the model-visible effective params; band endpoints are validation tolerance
  and live in rules and receipts. An endpoint that IS generation semantics
  becomes its own scalar param.
- Inherited params (re-declaring a chain-head param downstream) must NOT
  carry a default — receipt inheritance always wins; a default would be dead
  data.
- Params referenced by declarative-rule bounds or pattern sources must be
  always-present (default or required) and must NOT be `overridable`.
- Restraint: few params beat many; template-hardcoded "recommended values"
  must yield to params (the prompt says "per effective params").

**Runtime environment requirements** (same stage — both are
deployment-varying design): everything the pack's generation or DELIVERY
path needs beyond Node itself gets sorted here and declared in an optional
`env.json` in the pack directory. Typical triggers: the output medium needs
a converter (docx → pandoc; images → an assets dir or tool), an external
API needs a key (an env var), assets live at a site path. Declarative,
engine-inert — the loader reads only known files, so `env.json` never
affects pack loading or plugin compatibility:

```json
{
  "description": "docx delivery converts the rendered markdown with pandoc",
  "requires": [
    { "name": "pandoc", "kind": "binary", "check": "pandoc --version",
      "install": "https://pandoc.org/installing.html" },
    { "name": "MYTOOL_HOME", "kind": "dir", "check": "~/tools/mytool",
      "install": "download and unpack the assets there", "optional": true },
    { "name": "TRANSLATE_API_KEY", "kind": "env",
      "install": "export TRANSLATE_API_KEY=... (provider console)" }
  ]
}
```

Kinds: `binary` (`check` is a probe command, exit 0 = ok), `env` (`name` is
the env var that must be set), `dir` (`check` is a path, `~` expanded).
Mark genuinely optional entries with `"optional": true` — a failed required
entry blocks generation in the host's environment check with the `install`
hint shown to the user. Default is NO `env.json` (no special requirements);
declare only what a fresh machine would actually miss, and keep `install`
actionable (a command or URL, not prose). The standalone skill checks these
with `doctor --pack <name>`; the final gate's e2e box below assumes a
machine where every declared requirement passes.

### Stage 7 — Write the prompts and templates

One prompt per language. Skeleton (see `packs/cosmic-plan/prompts/`):
role/scene sentence → domain model section (**one pack, one vocabulary** —
only this stage's concepts) → output requirements (each field, where its
value comes from) → hard constraints (**the mirror of your rule set**) →
`{{materials}}`, `{{upstream}}`, `{{params}}` slots (missing `{{materials}}`
fails at load time).

Hard contract: hard constraints state only things rules can check, and cover
everything rules check. Bilingual packs: keep structure identical across
languages; only wording differs.

Template (Handlebars): renders the artifact for humans; follow the schema's
shape; no validation semantics. The section structure comes from the user's
answer at Gate 2: when a sample template was provided, map its sections onto
the schema fields and mirror THAT structure (the user's sample is the shape
of record); otherwise follow the section sketch approved in the gate. Close
the stage with **Gate 3**: render the golden sample through this template
(standalone skill: `template --pack <name>`; repo lane: any small script
compiling `templates/<lang>.hbs` over `samples/golden.json`) and show the
user the markdown; edit and re-preview until they approve it.

### Stage 8 — Verify (the ladder, cheap to expensive)

1. **`pack:check -- <dir>`** (layers 1-2): loader gate + per-language golden
   green + health sheet. Run after every asset, fix reds immediately.
2. **Mutation tests**: for every rule family, corrupt the golden
   sample deliberately, assert the checker catches it — one corruption per
   family, corrupt → validate → expect the rule id. On
   the packsDir lane, write a small throwaway script under
   `<workspace>/.docwright/tmp/` (e.g. `mutate-test-<pack>.mts` — keep the
   `.docwright` root clean, only `packs/` lives there) and run it FROM THE
   DOCWRIGHT CHECKOUT: import `loadPacks` from `src/pack-loader.ts` and
   `DocService` from `src/doc-service.ts`, clone each golden, apply one
   corruption per rule family, call `service.validate(cloned, params,
   { upstream: [consumedGolden] })`, and assert the expected rule id appears.
   The checkout matters: `node --import tsx/esm` resolves tsx from THAT
   checkout's dependencies — running the same command from the workspace
   fails with `ERR_MODULE_NOT_FOUND`. The `.gitignore` question for the tmp
   directory should already be settled at Gate 1; only if it was not, check
   before the first write: in a git-managed workspace the scratch scripts
   must never show up in `git status` — propose the `.docwright/tmp/` line
   and add it only on approval (ignore ONLY tmp — authored packs under
   `.docwright/packs/` are deliverables the user may want to commit).
   Delete the script afterwards; its
   PASS/FAIL log is what the deliverable record keeps. The standalone-skill
   lane needs no script at all: the skill CLI IS the engine — corrupt a copy
   of the golden with whatever the environment offers (node -e, jq, python —
   nothing is prescribed), run `check --pack <name> --artifact-path
   <mutated.json>` with the same params/upstream as the golden run, and
   assert the expected rule id appears in the receipt's failed rules.
   Mind two engine facts: function-rule issues carry the RULE's declared
   severity, and cross-artifact rules fail loud without upstream — mutate
   through the same entry point real validation uses.
3. **Deterministic loop test** (repo lane): scripted LLM seam feeds broken
   JSON through `doc_generate`; assert the repair loop converges, the receipt
   fields (hashes, params, rounds) are correct, termination reasons are right.
4. **Host smoke** (repo lane): `pnpm run smoke:host` — the packed plugin must
   boot in a real dsh host with all tools registered (no model call).
5. **Real e2e** (both lanes): run the plugin against a real model.
   - CLI: create a dsh profile, point `packsDir` at your pack directory,
     boot `dsh --profile <name>` and drive a generation task with real
     materials; confirm the artifact + green receipt land under the output
     root.
   - dsh web: install/reload the plugin (restart so apply re-runs), then in a
     session drive the generation and OBSERVE: the confirmation gate presents
     the param table before the first generation (unless confirmPolicy is
     none), the repair loop converges, the receipt is green, reuse returns
     `reused: true` with zero model rounds on a second identical call, and
     `doc_chain_status` accounts for every fan-out item.
     Drive the reuse observation with **file-based materials** (a real
     `input/` file, not `#!inline` text): an inline material hashes per call
     and can never reuse, so it hides a `reuse: false` default or a missing
     reuse declaration.
   - Exporters that post-process a green artifact (e.g. render a composed
     image) may write derived paths back into the artifact (say, a
     `demoStatic` field). That mutation invalidates the receipt hash — the
     workflow is generate → run exporter → `doc_validate` to re-seal. State
     this three-step rhythm in the pack's prompt so hosts follow it.
   A pack is not done because rules are green — it is done when a real model
   converges inside the loop you designed.

### Stage 9 — Register and document

- `version` starts at 0.1.0; any change to rule semantics bumps the version
  (old receipts become stale and chains re-generate — that is the point).
- `description`: bilingual (`{ "en": "...", "zh": "..." }`); the `en` line is
  what the model sees in `doc_packs` — state what the pack generates, what it
  consumes, and its granularity, in one sentence.
- Market metadata lives IN the manifest (see the table above): `author`,
  `tags`, `license`, `homepage`. The submission page locks whatever it
  reads from the archive, so write these before packing — a missing `author`
  or a `tags` entry outside the whitelist means hand-filling them on the
  submit page. A pack with an `env.json` mentions its runtime requirements
  in the description's tail ("needs pandoc for docx delivery") so installers
  know before downloading; the file itself rides the archive untouched.
- Repository lane: feature branch, full gates (tests, coverage, typecheck,
  build), merge, README/manual section, changelog entry. packsDir lane: the
  health sheet from `pack:check` plus the real e2e observation log are the
  deliverable record — include the mutation-test script and its output (the
  throwaway script from the ladder's step 2 is a deliverable on this lane,
  not a discardable artifact), and the e2e observation log covering the
  confirmation gate, convergence, green receipt, `reused: true` on a second
  file-based-inputs call, and `doc_chain_status` for chained packs.
- Publishing: packs go to the market's review queue one by one, unchanged.
  When Stage 5 concluded (and the user agreed) that the decomposition is a
  suite, ALSO submit the suite form into the same review queue — name,
  bilingual description, tags (same whitelist as packs), version, and the
  member list taken
  directly from this decomposition's result (no tarball: the suite is a
  form submission, not an archive). The suite goes live only after the
  review passes. Remember what going live means: from then on every member
  pack is suite-managed — single-pack install, update, and delete are refused
  for members everywhere (session tools and settings page alike), so member
  fixes ship by publishing the pack AND bumping the suite through review.

### Submitting to the pack market

Publishing is a submission pipeline, and review is a SEPARATE step owned by a
human reviewer — submit the pack, report the queue result, and stop there;
never merge submission and approval into one action on the author's behalf.

Channels (both drive the same REST; pick by environment):

- Browser: `<market>/submit.html` — upload the `.tgz`, watch the live
  machine-verification report; `/account.html` registers, sets the password,
  and — REQUIRED before any submission (403 otherwise) — the publisher org.
- CLI (from the market repository checkout): `scripts/submit-pack.mjs
  <archive.tgz> --author <display-name> --tags <a,b> --license <SPDX>` with
  `MARKET_URL` / `MARKET_EMAIL` / `MARKET_PASSWORD` in the environment
  (credentials travel env-only, never stored). Which market you hit follows
  the deployment's `marketUrl` config (dev instance vs production).

Packing: `tar czf <name>.tgz -C <packs-root> <name>/` — the archive top
level is the pack directory itself (a bare manifest.json at the archive
root also verifies). Size cap 50 MB.

Machine rules the server enforces (fail loud, from docs/features.md in the
market repository): same-name pending submission is rejected (one at a
time); `(name, version)` is unique across ALL history — deleting a pack
does NOT release it; updates require the ORIGINAL author account, a
strictly increasing semver, and a content change (a pure version bump is
rejected); `tags` are required (comma-separated whitelist). Green
`pack:check` output is the entry ticket — the server runs docwright's own
checker and nothing enters the review queue without it.

After approval the pack is live and installable (`doc_market_install`,
`install.mjs`, or the settings page). Suite members additionally ship by
publishing the pack AND bumping the suite through review.

## Final gate (every box checked)

- [ ] `pack:check` green on the pack directory (all languages)
- [ ] Every rule family has a mutation that is caught (repo lane: in the test suite)
- [ ] Prompt hard constraints mirror the rule set; slots present
- [ ] Gate 3 passed: golden sample rendered through the template and the
      output shape approved by the user (data source, genre, and sample
      template settled at Gate 2)
- [ ] Runtime environment sorted (Stage 6): declared requirements in
      `env.json` all pass on the target machine (`doctor --pack <name>` in
      the standalone skill); packs with no special needs ship no `env.json`
- [ ] Params walk complete (no dead defaults; invariants hold — the loader verifies)
- [ ] required-no-default params covered by `golden.params.json` if rules read them
- [ ] Real-model e2e observed: gate → converge → green receipt (+ reuse + chain status for chained packs)
- [ ] Reuse verified with file-based inputs: a second identical call returns
      `reused: true` at zero model rounds (deterministic packs declare
      `reuse: true`; inputs live in `input/`/`references/`, not inline)
- [ ] Version, bilingual description, and the health sheet recorded

## Where materials live (user vs runtime)

A topic directory separates the caller's own material from the chain's
working data:

- `input/` — material the caller wrote or gathered (briefs, screenshots,
  coordinates). Every file here resolves with `origin="user"`.
- `runtime/<stage>/` — inputs produced by an earlier stage and persisted so a
  later stage's regeneration anchors on them (a record brief, a step
  decomposition). Files here resolve with `origin="runtime"`; keep each
  stage's files under its own subdirectory.
- `output/` — artifacts, receipts, renders. Never a materials root.

The origin tag is model-visible in the prompt (`<material origin="..."
path="...">`), so when material text and an upstream artifact disagree, the
upstream receipt wins and the stale material gets corrected. A chain-head
pack (`consumes: []`) refuses runtime materials outright at `doc_generate` —
a head must start from the caller's own material, never from a downstream
conclusion. Pack authors don't implement this; the engine enforces it.

## Reuse packs: one current artifact per workspace

A pack that produces a project-singleton document (a project context, a
team profile, a glossary) declares `scope: "workspace"` and `reuse: true`.
The engine's reuse pre-check is content-addressed: it returns the existing
green artifact as-is (`reused: true`, zero LLM) only when the call's inputs
are EXACTLY the stored ones — materials compared by verbatim content hash,
plus pack version, ruleset snapshot, language, and the addressed artifact
name. Two consequences to design around:

- **Keep per-request variation OUT of a reuse pack's inputs.** A new
  requirement in the same project does not change the project context; the
  requirement-specific bits belong downstream (plan/req stages compose them
  from the shared context). If the consuming model re-derives a reuse
  pack's materials from each new requirement's wording, the verbatim hash
  never matches and the pack degenerates into regenerate-every-time — the
  mechanism works, the inputs defeat it.
- **Materialize self-composed inputs once, in a stable file.** The primary
  pattern needs no protocol at all: the consuming model composes the
  system-level material on the first generation — a project profile mirroring the
  context schema's fields (project name, background, system overview,
  module tree, roles, third-party systems, ID conventions, design
  principles); never requirement text, which belongs to the topic stages — writes it into the
  pack's materials root (references/ for a workspace pack, input/ for a
  topic stage) under a FIXED name, and passes that ref on every call —
  verbatim anchors then match, and re-runs skip like any other pack.
  When the USER has already dropped documents there, pass them as-is on
  every call — never rewrite user materials to fit a profile: anchors
  compare refs and content hashes, not shapes. The engine's no-inputs
  protocol (omit materials → serve the current green artifact or refuse)
  remains the fallback for calls that ignore this convention. The same
  discipline governs force: force: true is only for artifacts that are
  WRONG or built on changed facts.
- **The skip is an engine protocol, not pack prose.** For a workspace-scope
  reuse head, omitting materials means "the user specified no input": the engine serves the
  pack's current green artifact as-is (identity, version, ruleset snapshot,
  upstream anchors, extraction, and content hash all still verify) or
  refuses — a no-green miss is the first generation, and the refusal
  teaches the model to compose those inputs. Passing materials keeps
  verbatim content addressing. The model face (doc_packs / doc_generate
  descriptions) states this once; pack prompts stay about the DOCUMENT and
  never copy the flow. Chain heads only — a chained reuse pack's input is
  its upstream, and omitting materials there stays the normal
  upstream-only path.

## Fan-out and aggregation pattern

A chain that splits into many small units and later merges back into one
publishable document follows the walkthrough series' shape (the worked
example; see `walkthrough-doc`):

1. **Plan pack**: declares the tree that drives fan-out
   (`manifest.fanout: { array, idField, depth }`; nested arrays need
   `depth` ≥ 2). Pure data — narrative and process identity, no results.
2. **Per-unit packs**: one record per fan-out entry, addressed by
   `targetIndex`; each carries only what that stage produced plus small
   identity keys (`course`/`chapter`/`name`/`shot`). Results live here, never
   copied upward.
3. **Aggregation pack**: consumes plan + every record (+ any referenced
   side artifacts) and assembles ONE self-contained tree. The merge is a
   deterministic pure-function rule (`doc/matches-merge` in the walkthrough
   pack): the rule recomputes the expected tree from the upstreams and
   compares field by field — the model never copies data by hand, so copying
   mistakes are rejected, not rendered.
4. **Coverage**: `doc_chain_status` accounts every fan-out entry; the
   aggregation rule warns about planned-but-unwalked entries and supports an
   explicit `excluded` list for entries intentionally not published.

Reuse this shape as-is for the next fan-out domain. Extract a generic
merge/fan-out engine layer only when a second real domain proves the
abstraction (rule of three — the merge semantics are domain knowledge and
belong in pack rules, not engine code).

