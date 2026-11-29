# Installing a scenario pack from the market

This guide is self-contained: everything below works in a dsh session with the docwright plugin installed. No `install.mjs`, no shell commands, no restart.

## When this applies

The user asks to install, add, fetch, or get a scenario pack — by name ("帮我安装 cosmic-context 技能", "install the resume pack") or by the document type they need ("装一个生成会议纪要的 pack") — or a whole SUITE ("安装整套 cosmic", "安装 cosmic 套件", "install the cosmic suite"; a suite is a named set of packs the market curates). Both are installed from the deployment's pack market.

## Step 1 — check what is already installed (always first)

Call `doc_packs` before anything else. It lists every installed pack with its version.

- **The pack is already installed at the market's current version**: tell the user it is already available and skip the install entirely — go straight to using it.
- **The pack is already installed but older**: no separate update call is needed — `doc_market_install` updates an existing pack name in place (Step 3 handles both install and update), or the user can use the settings page's Packs tab (check for updates).
- **The pack is not installed**: continue with Step 2. Some of its dependencies may already be installed; the install closure skips members already at the market version.
- **A SUITE was asked for**: the same check applies to the suite as a whole. Every member already installed at the market version → tell the user the suite is complete and skip the install. Some members installed, some missing → it is a top-up install: continue with Step 2, and in the confirmation table point out which members are skipped as already current.

Only when something is actually missing (or outdated and the user wants the new version) does installing make sense. Never install a pack or suite the user already has without saying so.

## Step 2 — find the pack (skip when the name is explicit)

Call `doc_market_search` with keywords you compose from the user's intent (document genre + domain words; English matches best). Each hit carries name, description, version, consumed pack types, the suites it belongs to, and the install option; a query that matches a whole suite also returns a suite card (its members list). Present the plausible hit(s) and confirm the exact name with the user when more than one fits. If the user gave an exact pack or suite name, skip this step.

**Suite branch**: packs that BELONG to a suite are hidden from the market's pack listing — a member-name query returns the SUITE card, not the pack (the card lists the members). So when the user names a member pack, or asks for the whole set ("整套"), install the suite with `doc_market_install { "suite": "<name>" }` (Step 3-4 are identical, with `suite` instead of `pack`), saying that the members install together. Only packs OUTSIDE every suite appear as single-pack hits and install one by one as before.

The market URL is deployment state: the tools read `marketUrl` from the plugin config (default `https://dm.shrwk.com`). Never hardcode a market other than the one the deployment is configured with — the same tools serve test and production markets. A market that does not support suites returns no suite cards; single-pack installs work exactly as before.

## Step 3 — ask for confirmation (always)

Call `doc_market_install` with `{ "pack": "<name>" }` or `{ "suite": "<name>" }` and WITHOUT `confirm`. The result is a `pendingConfirmation` table listing the whole install plan: for a pack, the requested pack plus every pack it consumes (transitively); for a suite, every member pack plus the upstreams members pull in — suite members and consumed upstreams are labeled differently in the table. Each row carries the market version, the source market, and the target `packsDir`. Present this table to the user in plain language (for a chain pack, say that the dependencies install along with it; for a suite, say which entries are the members and which came along as upstreams). For anything already installed and only being updated/topped-up, say so explicitly — already-current members are marked as skipped.

Never self-confirm: do not call with `confirm: true` before the user has seen the table and approved it. If the user declines, stop — nothing has been written at this point.

## Step 4 — execute

After approval, re-call `doc_market_install` with `confirm: true` added. The install verifies each download against the market index (sha256, manifest name, content hash), lands them atomically in the `packsDir`, and hot-reloads the pack map once at the end. Members already installed at the market version are skipped; an existing pack name is updated in place; a mid-install failure keeps what already landed (retrying the same suite only installs the missing pieces).

The result lists what landed (`installed: name@version` entries). The packs are usable in THIS session immediately — no restart and no new session.

## Step 5 — verify and continue

Call `doc_packs` to confirm the pack (and its dependencies) now appear, then continue the user's original task with `doc_generate`. Upstream packs the chain needs are part of the closure, so a chained scenario works right away.

## First run — the LLM route

`doc_packs` also carries an `llm` section: the provider/model route docwright generates with. When `llm.configured` is **false**, `doc_generate` refuses — settle the route as part of the flow, BEFORE any generate:

1. Read the candidate provider ids from `llm.activeProviders` (this host's actually-served routes) and pick the one that fits the deployment. When `llm` reports `missing` (a half-set config — one field present, the other absent), the same call completes it.
2. Call `doc_set_route { provider, model }`. The tool validates the provider against this host (and the model against the provider's catalog, best effort) and writes immediately — no confirmation table appears. The write replaces BOTH fields as a pair: a half-set config is overwritten whole, not merged field-by-field.
3. Report right after: tell the user which provider/model is now in effect, that it is recorded in the profile patch, and that they can change it anytime (this tool, or the Docwright settings panel). When the route CHANGED, say what it changed from.
4. Continue the user's task with `doc_generate`.

There is no confirmation table anywhere on this path — the transparency is the immediate report. The trigger discipline matters more than a gate would: switch routes ONLY on user request or to repair an `llm.warning` (the configured provider dropped off this host); never proactively for quality or cost reasons — if you believe a different model would serve better, propose it in conversation first.

After the write the plugin re-composes with the new route; if a call right after reports "unknown tool", the re-composition is still in flight — wait a moment, call `doc_packs` (`llm.configured` true), and continue. Alternatives outside a session: the Docwright settings panel (provider/model fields, "Save settings"), or `config.provider` / `config.model` in the profile patch (`cordis.patch.yml`) of the active profile.

## Common situations

- **Market unreachable**: the tool fails with a clear error naming the market URL. Relay it; do not fabricate packs or copy files by hand.
- **Pack not on this market**: the error says the pack is not listed at the configured market. Offer `doc_market_search` for alternatives, or tell the user the pack must be published to this market first.
- **Pack belongs to a suite (suiteManaged)**: the single-pack install/update/delete lane refuses suite members — they are managed through their suite. Relay the error's suite name(s) and offer the suite install; the consumed upstreams a suite pulls in stay ordinary packs and CAN still be managed on their own. A market without suites never refuses: single-pack installs work exactly as before.
- **Suite not on this market**: the error says the suite is not offered at the configured market (an old market may not support suites at all). Fall back to installing the packs the user actually needs one by one, via `doc_market_search`.
- **User wants a document type nobody wrote**: after a market search comes back empty, use the `docwright-pack-authoring` skill to author a new pack.
- **Updating instead of installing**: the same tool updates an already-installed pack name; the settings page's Packs tab offers check-for-updates and delete as well. Deleting a pack other installed packs depend on is refused (packInUse) unless the user explicitly confirms the break. Packs that BELONG to a suite have no per-pack buttons at all — their update/delete live on the Suites tab.
- **CLI fallback (outside a dsh session only)**: `node install.mjs <pack> --index <marketUrl>/api/index` — this is the market server's legacy installer, not part of the dsh plugin. Prefer the session tools; they run the same verified pipeline and add the confirmation gate.
